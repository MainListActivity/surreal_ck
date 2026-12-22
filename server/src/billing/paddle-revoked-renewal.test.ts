import { expect, test } from "bun:test";
import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import type { OpsAlert } from "../ops-alert/ops-alert";
import type { PaddleFetcher } from "./paddle-api";
import {
  discoverRevokedRenewals,
  readRevokedRenewalNotice,
  runRevokedRenewalWatchOnce,
} from "./paddle-revoked-renewal";

const environment = "sandbox" as const;
const sub = "sub_" + "r".repeat(26);
const customer = "ctm_" + "c".repeat(26);
const otherCustomer = "ctm_" + "d".repeat(26);
const workspace = new RecordId("workspace", "revoked-renewal");
const watchKey = new RecordId("paddle_revoked_renewal_watch", [environment, sub]);
const day = 24 * 60 * 60_000;
// Keep the fixture clock near wall time so lease_until checks against Date.now() stay valid.
const now = Date.now();
const nextBill = now + 10 * day;

type Proof = { subscription: RecordId; workspace: RecordId; customer: string; reason: "refund" | "chargeback" };
type Binding = {
  id: RecordId; subscription_id: string; customer_id: string; workspace: RecordId; status?: string;
};
type WatchRow = {
  id: RecordId; environment: typeof environment; subscription_id: string; customer_id: string;
  workspace: RecordId; state: "unknown" | "renewing" | "stopped"; terminal: boolean;
  next_billed_at?: DateTime; observed_at?: DateTime; last_alert_at?: DateTime; urgent_for?: DateTime;
  company_open: boolean; episode: number; recovery_queue: string[];
  next_check_at?: DateTime; lease_token?: string; lease_until?: DateTime;
};

function stamp(ms: number) {
  return new DateTime(new Date(ms).toISOString());
}

function reply<T>(rows: T) {
  const done = { collect: async () => rows };
  return { ...done, retry: () => done, signal: () => done };
}

function paddleSubscription(overrides: Record<string, unknown> = {}) {
  return Response.json({
    data: {
      id: sub, customer_id: customer, status: "active", collection_mode: "automatic",
      next_billed_at: new Date(nextBill).toISOString(), scheduled_change: null, ...overrides,
    },
  });
}

function createDb(seed: {
  bindings?: Binding[];
  proofs?: Proof[];
  watches?: WatchRow[];
}) {
  const bindings = [...(seed.bindings ?? [])];
  const proofs = [...(seed.proofs ?? [])];
  const watches = new Map((seed.watches ?? []).map(row => [String(row.id), { ...row, recovery_queue: [...row.recovery_queue] }]));
  const calls: string[] = [];

  const db = {
    query(sql: string, params?: Record<string, unknown>) {
      calls.push(sql);
      if (sql.includes("FROM billing_subscription")) {
        const cursor = params?.cursor as RecordId | undefined;
        const page = bindings
          .filter(row => !cursor || String(row.id) > String(cursor))
          .sort((a, b) => String(a.id).localeCompare(String(b.id)))
          .slice(0, 32);
        return reply([page]);
      }
      if (sql.includes("FROM quota_subscription_item")) {
        const sources = new Set((params?.sources as RecordId[] | undefined)?.map(String) ?? []);
        return reply([proofs.filter(row => sources.has(String(row.subscription)))]);
      }
      if (sql.includes("INSERT IGNORE INTO paddle_revoked_renewal_watch")) {
        for (const candidate of params?.candidates as WatchRow[]) {
          if (!watches.has(String(candidate.id))) {
            watches.set(String(candidate.id), {
              ...candidate, state: "unknown", terminal: false, company_open: false,
              episode: 1, recovery_queue: [],
            });
          }
        }
        return reply([undefined]);
      }
      if (sql.includes("SELECT id, next_check_at FROM paddle_revoked_renewal_watch")) {
        const at = (params?.at as DateTime).toDate().getTime();
        const due = [...watches.values()]
          .filter(row => row.environment === params?.environment
            && row.next_check_at && row.next_check_at.toDate().getTime() <= at
            && (!row.lease_until || row.lease_until.toDate().getTime() <= at))
          .sort((a, b) => a.next_check_at!.toDate().getTime() - b.next_check_at!.toDate().getTime()
            || String(a.id).localeCompare(String(b.id)))
          .slice(0, 4)
          .map(row => ({ id: row.id, next_check_at: row.next_check_at }));
        return reply([due]);
      }
      if (sql.includes("UPDATE ONLY $id SET lease_token")) {
        const id = String(params?.id);
        const row = watches.get(id);
        const at = (params?.at as DateTime).toDate().getTime();
        if (!row || !row.next_check_at || row.next_check_at.toDate().getTime() > at
          || (row.lease_until && row.lease_until.toDate().getTime() > at)) {
          return reply([undefined]);
        }
        row.lease_token = params?.lease as string;
        row.lease_until = params?.until as DateTime;
        return reply([{ ...row }]);
      }
      if (sql.includes("SELECT * FROM ONLY $id")) {
        return reply([watches.get(String(params?.id))]);
      }
      if (sql.includes("UPDATE ONLY $id SET state")) {
        const id = String(params?.id);
        const row = watches.get(id);
        // Unit fixture treats a matching lease token as ownership; wall-clock drift is covered in integration.
        if (!row || row.lease_token !== params?.lease) {
          return reply([undefined]);
        }
        Object.assign(row, {
          state: params?.state, observed_at: params?.at, terminal: params?.terminal,
          next_billed_at: params?.nextBill, episode: params?.episode,
          company_open: params?.open, recovery_queue: [...(params?.queue as string[])],
          last_alert_at: params?.last, urgent_for: params?.urgentFor,
        });
        return reply([row.id]);
      }
      if (sql.includes("UPDATE ONLY $id SET company_open")) {
        const id = String(params?.id);
        const row = watches.get(id);
        if (!row || row.lease_token !== params?.lease) return reply([undefined]);
        Object.assign(row, {
          company_open: params?.open, last_alert_at: params?.last, urgent_for: params?.urgentFor,
          recovery_queue: [...(params?.remaining as string[])],
          next_check_at: params?.nextCheck, lease_until: undefined, lease_token: undefined,
        });
        return reply([undefined]);
      }
      throw new Error(`unexpected sql: ${sql.slice(0, 120)}`);
    },
  } as unknown as Pick<SurrealSession, "query">;

  return { db, watches, calls, bindings, proofs };
}

async function sweep(options: {
  db: Pick<SurrealSession, "query">;
  fetcher?: PaddleFetcher;
  send?: (alert: OpsAlert) => Promise<void>;
  at?: number;
}) {
  return runRevokedRenewalWatchOnce(options.db, {
    environment, apiKey: "fixture", fetcher: options.fetcher ?? (async () => paddleSubscription()),
    send: options.send ?? (async () => {}), now: () => options.at ?? now,
  });
}

test("历史全额退款撤权且订阅仍有效：发现后告警一次", async () => {
  const alerts: OpsAlert[] = [];
  const { db, watches } = createDb({
    bindings: [{
      id: new RecordId("billing_subscription", [environment, sub]),
      subscription_id: sub, customer_id: customer, workspace,
    }],
    proofs: [{
      subscription: new RecordId("quota_subscription", ["paddle", environment, sub]),
      workspace, customer, reason: "refund",
    }],
  });
  expect(await discoverRevokedRenewals(db, environment)).toBeUndefined();
  expect(watches.get(String(watchKey))?.subscription_id).toBe(sub);
  // Discover stamps next_check_at with DateTime.now(); advance the sweep clock past it.
  expect(await sweep({
    db, at: Date.now() + 1_000, send: async alert => { alerts.push(alert); },
  })).toBe("renewing");
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toMatchObject({
    key: `paddle-revoked-renewal:${environment}:${sub}:episode1`,
    severity: "critical",
  });
  expect(alerts[0]?.title).toContain(new Date(nextBill).toISOString().slice(0, 10));
  expect(watches.get(String(watchKey))).toMatchObject({ company_open: true, state: "renewing", episode: 1 });
});

test("每日提醒与 72 小时独立键；投递失败会重试", async () => {
  const alerts: OpsAlert[] = [];
  let failFirst = true;
  const { db } = createDb({
    watches: [{
      id: watchKey, environment, subscription_id: sub, customer_id: customer, workspace,
      state: "renewing", terminal: false, company_open: true, episode: 1, recovery_queue: [],
      next_check_at: stamp(now - 1), last_alert_at: stamp(now - day),
      next_billed_at: stamp(now + 2 * 60 * 60_000),
    }],
    proofs: [{
      subscription: new RecordId("quota_subscription", ["paddle", environment, sub]),
      workspace, customer, reason: "refund",
    }],
  });
  const urgentBill = now + 2 * 60 * 60_000;
  await sweep({
    db,
    at: now,
    fetcher: async () => paddleSubscription({ next_billed_at: new Date(urgentBill).toISOString() }),
    send: async alert => {
      if (failFirst && alert.key.endsWith(":72h")) {
        failFirst = false;
        throw new Error("outlet unavailable");
      }
      alerts.push(alert);
    },
  });
  expect(alerts.map(alert => alert.key)).toEqual([
    `paddle-revoked-renewal:${environment}:${sub}:episode1`,
  ]);
  // 72h delivery failed → still due; next sweep retries the independent key.
  expect(await sweep({
    db,
    at: now + 60_000,
    fetcher: async () => paddleSubscription({ next_billed_at: new Date(urgentBill).toISOString() }),
    send: async alert => { alerts.push(alert); },
  })).toBe("renewing");
  expect(alerts.map(alert => alert.key)).toEqual([
    `paddle-revoked-renewal:${environment}:${sub}:episode1`,
    `paddle-revoked-renewal:${environment}:${sub}:episode1:72h`,
  ]);
});

test("两个后端同时扫描不重复领取", async () => {
  const alerts: OpsAlert[] = [];
  const { db } = createDb({
    watches: [{
      id: watchKey, environment, subscription_id: sub, customer_id: customer, workspace,
      state: "unknown", terminal: false, company_open: false, episode: 1, recovery_queue: [],
      next_check_at: stamp(now - 1),
    }],
    proofs: [{
      subscription: new RecordId("quota_subscription", ["paddle", environment, sub]),
      workspace, customer, reason: "refund",
    }],
  });
  const [first, second] = await Promise.all([
    sweep({ db, send: async alert => { alerts.push(alert); } }),
    sweep({ db, send: async alert => { alerts.push(alert); } }),
  ]);
  expect([first, second].sort()).toEqual(["idle", "renewing"]);
  expect(alerts).toHaveLength(1);
});

test("状态未知不发恢复；确认停止后分别恢复已发出的键", async () => {
  const alerts: OpsAlert[] = [];
  const { db, watches } = createDb({
    watches: [{
      id: watchKey, environment, subscription_id: sub, customer_id: customer, workspace,
      state: "renewing", terminal: false, company_open: true, episode: 1, recovery_queue: [],
      next_check_at: stamp(now - 1), last_alert_at: stamp(now - day),
      urgent_for: stamp(nextBill), next_billed_at: stamp(nextBill),
    }],
    proofs: [{
      subscription: new RecordId("quota_subscription", ["paddle", environment, sub]),
      workspace, customer, reason: "chargeback",
    }],
  });

  expect(await sweep({
    db, send: async alert => { alerts.push(alert); },
    fetcher: async () => new Response(null, { status: 503 }),
  })).toBe("unknown");
  expect(alerts.every(alert => !alert.key.includes(":recovery:"))).toBe(true);
  expect(watches.get(String(watchKey))).toMatchObject({ company_open: true, episode: 1 });

  alerts.length = 0;
  expect(await sweep({
    db, at: now + 60_000, send: async alert => { alerts.push(alert); },
    fetcher: async () => paddleSubscription({ status: "canceled", next_billed_at: null }),
  })).toBe("stopped");
  expect(alerts).toHaveLength(1);
  expect(alerts[0]?.severity).toBe("info");
  expect(alerts[0]?.key).toContain(":episode1:recovery:");
  expect(watches.get(String(watchKey))?.recovery_queue).toHaveLength(1);
  expect(watches.get(String(watchKey))?.recovery_queue[0]).toContain(":episode1:72h:recovery:");

  // Recoveries are drained one key per sweep so a flaky outlet cannot drop the second notice.
  expect(await sweep({
    db, at: now + 120_000, send: async alert => { alerts.push(alert); },
    fetcher: async () => paddleSubscription({ status: "canceled", next_billed_at: null }),
  })).toBe("stopped");
  expect(alerts).toHaveLength(2);
  expect(alerts.every(alert => alert.severity === "info" && alert.key.includes(":recovery:"))).toBe(true);
  expect(alerts.some(alert => alert.key.includes(":episode1:72h:recovery:"))).toBe(true);
  expect(watches.get(String(watchKey))).toMatchObject({
    company_open: false, terminal: true, episode: 2, recovery_queue: [],
  });
});

test("真实拒付触发；预约恢复与欠费预约取消都不算已停止；部分退款与客户不匹配不采信", async () => {
  const cases: { name: string; proof?: Proof["reason"] | null; paddle: Record<string, unknown>; expect: string }[] = [
    {
      name: "chargeback-renewing", proof: "chargeback",
      paddle: {}, expect: "renewing",
    },
    {
      name: "paused-resume", proof: "refund",
      paddle: {
        status: "paused", scheduled_change: {
          action: "resume", effective_at: new Date(now + day).toISOString(),
          resume_at: new Date(now + day).toISOString(),
        }, next_billed_at: new Date(nextBill).toISOString(),
      }, expect: "unknown",
    },
    {
      name: "past-due-cancel", proof: "refund",
      paddle: {
        status: "past_due",
        scheduled_change: { action: "cancel", effective_at: new Date(now + day).toISOString() },
        next_billed_at: new Date(nextBill).toISOString(),
      }, expect: "unknown",
    },
    {
      name: "partial-no-proof", proof: null,
      paddle: {}, expect: "unknown",
    },
    {
      name: "customer-mismatch", proof: "refund",
      paddle: { customer_id: otherCustomer }, expect: "unknown",
    },
  ];

  for (const item of cases) {
    const alerts: OpsAlert[] = [];
    const { db } = createDb({
      watches: [{
        id: watchKey, environment, subscription_id: sub, customer_id: customer, workspace,
        state: "unknown", terminal: false, company_open: false, episode: 1, recovery_queue: [],
        next_check_at: stamp(now - 1),
      }],
      proofs: item.proof ? [{
        subscription: new RecordId("quota_subscription", ["paddle", environment, sub]),
        workspace, customer, reason: item.proof,
      }] : [],
    });
    const outcome = await sweep({
      db,
      send: async alert => { alerts.push(alert); },
      fetcher: async () => paddleSubscription(item.paddle),
    });
    expect({ name: item.name, outcome, alerted: alerts.length }).toEqual({
      name: item.name, outcome: item.expect, alerted: item.expect === "renewing" ? 1 : 0,
    });
  }
});

test("账单提示：有权管理显示续费日或未知，无权只联系付款方", async () => {
  const proof = {
    subscription: new RecordId("quota_subscription", ["paddle", environment, sub]),
    workspace, customer, reason: "refund" as const,
  };
  const binding = {
    subscription_id: sub, customer_id: customer, workspace, status: "active",
    snapshotAt: stamp(now - 60_000),
  };
  const renewing = createDb({
    proofs: [proof],
    watches: [{
      id: watchKey, environment, subscription_id: sub, customer_id: customer, workspace,
      state: "renewing", terminal: false, company_open: true, episode: 1, recovery_queue: [],
      observed_at: stamp(now - 60_000), next_billed_at: stamp(nextBill),
    }],
  });
  expect(await readRevokedRenewalNotice(renewing.db, environment, binding, true, now)).toEqual({
    kind: "renewing", cause: "refund", nextBilledAt: new Date(nextBill).toISOString(),
  });
  expect(await readRevokedRenewalNotice(renewing.db, environment, binding, false, now)).toEqual({
    kind: "contact",
  });

  const unknown = createDb({ proofs: [proof] });
  expect(await readRevokedRenewalNotice(unknown.db, environment, binding, true, now)).toEqual({
    kind: "unknown", cause: "refund",
  });

  const mismatch = createDb({
    proofs: [proof],
    watches: [{
      id: watchKey, environment, subscription_id: sub, customer_id: otherCustomer, workspace,
      state: "renewing", terminal: false, company_open: true, episode: 1, recovery_queue: [],
      observed_at: stamp(now - 60_000), next_billed_at: stamp(nextBill),
    }],
  });
  expect(await readRevokedRenewalNotice(mismatch.db, environment, binding, true, now)).toEqual({
    kind: "unknown", cause: "refund",
  });
});

test("迁移 104 只定义巡检表与到期索引，不做数据回填", async () => {
  const sql = await Bun.file(new URL("../../../shared/sql/system/104-paddle-revoked-renewal-watch.surql", import.meta.url)).text();
  expect(sql).toContain("DEFINE TABLE IF NOT EXISTS paddle_revoked_renewal_watch SCHEMAFULL PERMISSIONS NONE");
  expect(sql).toContain("DEFINE INDEX IF NOT EXISTS paddle_revoked_renewal_due");
  expect(sql).toContain("recovery_queue");
  expect(sql).not.toMatch(/\b(?:DELETE|REMOVE|DROP|UPDATE|UPSERT|INSERT)\b/iu);
});
