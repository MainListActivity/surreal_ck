import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { DateTime, RecordId, type SurrealSession } from "surrealdb";
import type { OpsAlert } from "../ops-alert/ops-alert";
import { env, overrideEnv, type ServerEnv } from "../env";
import { startServer, type StartServerDeps } from "../startup";
import { startupPhase } from "../startup-state";
import * as selfHostLicense from "../self-host/license";
import { startPaddleRevokedRenewalWatch } from "./paddle-revoked-renewal";
import type { PaddleFetcher } from "./paddle-api";

const environment = "sandbox" as const;
const sub = "sub_" + "s".repeat(26);
const customer = "ctm_" + "t".repeat(26);
const workspace = new RecordId("workspace", "revoked-renewal-startup");
const day = 24 * 60 * 60_000;
const previousEnv: Partial<ServerEnv> = {
  DEPLOYMENT_MODE: env.DEPLOYMENT_MODE,
  PADDLE_ENVIRONMENT: env.PADDLE_ENVIRONMENT,
  PADDLE_API_KEY: env.PADDLE_API_KEY,
};

type Proof = { subscription: RecordId; workspace: RecordId; customer: string; reason: "refund" | "chargeback" };
type Binding = {
  id: RecordId; subscription_id: string; customer_id: string; workspace: RecordId;
};
type WatchRow = {
  id: RecordId; environment: typeof environment; subscription_id: string; customer_id: string;
  workspace: RecordId; state: "unknown" | "renewing" | "stopped"; terminal: boolean;
  next_billed_at?: DateTime; observed_at?: DateTime; last_alert_at?: DateTime; urgent_for?: DateTime;
  company_open: boolean; episode: number; recovery_queue: string[];
  next_check_at?: DateTime; lease_token?: string; lease_until?: DateTime;
};

function reply<T>(rows: T) {
  const done = { collect: async () => rows };
  return { ...done, retry: () => done, signal: () => done };
}

function paddleSubscription(overrides: Record<string, unknown> = {}) {
  const nextBill = Date.now() + 10 * day;
  return Response.json({
    data: {
      id: sub, customer_id: customer, status: "active", collection_mode: "automatic",
      next_billed_at: new Date(nextBill).toISOString(), scheduled_change: null, ...overrides,
    },
  });
}

function createDb(seed: { bindings?: Binding[]; proofs?: Proof[]; watches?: WatchRow[] }) {
  const bindings = [...(seed.bindings ?? [])];
  const proofs = [...(seed.proofs ?? [])];
  const watches = new Map((seed.watches ?? []).map(row => [String(row.id), { ...row, recovery_queue: [...row.recovery_queue] }]));

  const db = {
    query(sql: string, params?: Record<string, unknown>) {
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
      if (sql.includes("UPDATE ONLY $id SET state")) {
        const id = String(params?.id);
        const row = watches.get(id);
        if (!row || row.lease_token !== params?.lease) return reply([undefined]);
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

  return { db, watches };
}

function refundSampleDb() {
  return createDb({
    bindings: [{
      id: new RecordId("billing_subscription", [environment, sub]),
      subscription_id: sub, customer_id: customer, workspace,
    }],
    proofs: [{
      subscription: new RecordId("quota_subscription", ["paddle", environment, sub]),
      workspace, customer, reason: "refund",
    }],
  });
}

function controlledTimers() {
  let intervalHandler: (() => void) | undefined;
  let intervalCleared = false;
  return {
    get handler() { return intervalHandler; },
    get cleared() { return intervalCleared; },
    setInterval(handler: () => void) {
      intervalHandler = handler;
      intervalCleared = false;
      return 1;
    },
    clearInterval() {
      // 保留 handler 引用，便于断言 stop 之后误触也不会再跑。
      intervalCleared = true;
    },
    // 不自动触发看门狗 / abort；首轮由 startQuotaLoop 同步 runTick。
    setTimeout() { return 1; },
    clearTimeout() {},
  };
}

function bootDeps(overrides: StartServerDeps = {}): StartServerDeps {
  return {
    host: "127.0.0.1",
    port: 18137,
    envName: "test",
    backgroundWorkers: true,
    probeNativeQuotaHttp: async () => {},
    initRootConnection: async () => {},
    checkRootConnection: async () => true,
    initHealthProbe: async () => {},
    verifyNativeQuotaRootHandshake: async () => {},
    ensureSystemSchema: async () => {},
    ensurePlatformContentSchema: async () => {},
    assertLegacyContentMigrated: async () => {},
    verifyLegacyContentCopy: async () => {},
    initContentPublisherSession: async () => {},
    initContentProjectionSession: async () => {},
    defineContentReaderAccess: async () => {},
    reconcileCitationResolutions: async () => {},
    seedSystemAdmins: async () => {},
    seedPlatformOperators: async () => {},
    seedQuotaPlans: async () => {},
    migrateAllWorkspaces: async () => ({ total: 0, migrated: [], held: [] }),
    createApp: () => ({ fetch: () => new Response("ready") }),
    serve: () => ({ stop: () => {} }),
    startReconcileLoop: () => ({ stop() {} }),
    startFunnelLoop: () => ({ stop() {} }),
    startPaddleReconciliation: () => undefined,
    startPaddleBillingCountry: () => undefined,
    startPaddlePeriodEndChange: () => undefined,
    startQuotaRuntime: () => ({ stop() {} }),
    startEmployeeReconciler: () => ({ async stop() {} }),
    startTestSubjectReaper: () => ({ stop() {} }),
    startProvisioningConvergence: () => ({ stop() {} }),
    startInvitationConvergence: () => ({ stop() {} }),
    closeRootConnection: async () => {},
    closeHealthProbe: async () => {},
    closeContentPublisherSession: async () => {},
    closeContentProjectionSession: async () => {},
    ...overrides,
  };
}

/** 等 startQuotaLoop 当前 tick 把 inflight 清掉，避免手动触发下一轮被跳过。 */
async function settleTick() {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

afterEach(() => {
  overrideEnv(previousEnv);
  startupPhase.current = "ready";
});

describe("paddle revoked renewal watch via startServer", () => {
  test("配置满足时启动并就绪后首轮巡检自动执行，历史全额退款样本产生告警", async () => {
    const { db } = refundSampleDb();
    const alerts: OpsAlert[] = [];
    const alerted = Promise.withResolvers<void>();
    const timers = controlledTimers();
    let clock = Date.now() + 1_000;

    const running = await startServer(bootDeps({
      startPaddleRevokedRenewalWatch: () => startPaddleRevokedRenewalWatch({
        environment,
        apiKey: "pdl_sdbx_apikey_startup_fixture",
        withSession: async (_database, _namespace, run) => run(db),
        fetcher: async () => paddleSubscription(),
        send: async alert => {
          alerts.push(alert);
          alerted.resolve();
        },
        now: () => clock,
        setInterval: timers.setInterval,
        clearInterval: timers.clearInterval,
        setTimeout: timers.setTimeout,
        clearTimeout: timers.clearTimeout,
      }),
    }));

    expect(startupPhase.current).toBe("ready");
    await alerted.promise;
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      key: `paddle-revoked-renewal:${environment}:${sub}:episode1`,
      severity: "critical",
    });

    await running.shutdown("SIGTERM");
    expect(timers.cleared).toBe(true);
  });

  test("私有部署、后台循环关闭、缺 Paddle 环境或 API key 时不启动且不影响就绪", async () => {
    // 后台循环关闭：接线被 backgroundWorkers 挡住，注入的启动函数不会被调用。
    let backgroundStarted = false;
    const backgroundOff = await startServer(bootDeps({
      backgroundWorkers: false,
      startPaddleRevokedRenewalWatch: () => {
        backgroundStarted = true;
        return { stop() {} };
      },
    }));
    expect(startupPhase.current).toBe("ready");
    expect(backgroundStarted).toBe(false);
    await backgroundOff.shutdown("SIGTERM");

    // 缺 Paddle 配置：正式启动函数被调用但立即返回，后端仍可关停。
    overrideEnv({ PADDLE_ENVIRONMENT: undefined, PADDLE_API_KEY: undefined });
    let missingHandle: ReturnType<typeof startPaddleRevokedRenewalWatch> = { stop() {} };
    const missingConfig = await startServer(bootDeps({
      startPaddleRevokedRenewalWatch: () => {
        missingHandle = startPaddleRevokedRenewalWatch();
        return missingHandle;
      },
    }));
    expect(startupPhase.current).toBe("ready");
    expect(missingHandle).toBeUndefined();
    await missingConfig.shutdown("SIGTERM");

    // 私有部署：调用点 !selfHosted 闸门挡住，注入的启动函数不会被调用。
    overrideEnv({ DEPLOYMENT_MODE: "self-host" });
    const license = spyOn(selfHostLicense, "assertSelfHostedLicense").mockResolvedValue("/tmp/fixture-self-host");
    let selfHostStarted = false;
    try {
      const selfHosted = await startServer(bootDeps({
        startPaddleRevokedRenewalWatch: () => {
          selfHostStarted = true;
          return { stop() {} };
        },
      }));
      expect(startupPhase.current).toBe("ready");
      expect(selfHostStarted).toBe(false);
      await selfHosted.shutdown("SIGTERM");
    } finally {
      license.mockRestore();
    }
  });

  test("首轮 Paddle 读取失败时后端照常可用，下一轮会重试", async () => {
    const { db } = refundSampleDb();
    const timers = controlledTimers();
    let clock = Date.now() + 1_000;
    let fetchCalls = 0;
    const firstFetch = Promise.withResolvers<void>();
    const secondFetch = Promise.withResolvers<void>();
    const fetcher: PaddleFetcher = async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) firstFetch.resolve();
      if (fetchCalls === 2) secondFetch.resolve();
      return new Response(null, { status: 503 });
    };

    const running = await startServer(bootDeps({
      createApp: () => ({ fetch: () => new Response("ready") }),
      startPaddleRevokedRenewalWatch: () => startPaddleRevokedRenewalWatch({
        environment,
        apiKey: "pdl_sdbx_apikey_startup_fixture",
        withSession: async (_database, _namespace, run) => run(db),
        fetcher,
        send: async () => {},
        now: () => clock,
        setInterval: timers.setInterval,
        clearInterval: timers.clearInterval,
        setTimeout: timers.setTimeout,
        clearTimeout: timers.clearTimeout,
      }),
    }));

    expect(startupPhase.current).toBe("ready");
    await firstFetch.promise;
    await settleTick();
    expect(fetchCalls).toBe(1);
    // 后端仍处于就绪态，可正常关停路径之外的观测面保持可用。
    expect(startupPhase.current).toBe("ready");

    // 推进时钟越过 retryInterval，手动触发下一轮 interval。
    clock += 2 * 60_000;
    expect(timers.handler).toBeTypeOf("function");
    timers.handler?.();
    await secondFetch.promise;
    expect(fetchCalls).toBe(2);

    await running.shutdown("SIGTERM");
    expect(timers.cleared).toBe(true);
  });

  test("收到停止信号后不再安排新一轮", async () => {
    const { db } = refundSampleDb();
    const timers = controlledTimers();
    let clock = Date.now() + 1_000;
    let fetchCalls = 0;
    const first = Promise.withResolvers<void>();
    const fetcher: PaddleFetcher = async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) first.resolve();
      return paddleSubscription();
    };

    const running = await startServer(bootDeps({
      startPaddleRevokedRenewalWatch: () => startPaddleRevokedRenewalWatch({
        environment,
        apiKey: "pdl_sdbx_apikey_startup_fixture",
        withSession: async (_database, _namespace, run) => run(db),
        fetcher,
        send: async () => {},
        now: () => clock,
        setInterval: timers.setInterval,
        clearInterval: timers.clearInterval,
        setTimeout: timers.setTimeout,
        clearTimeout: timers.clearTimeout,
      }),
    }));

    await first.promise;
    expect(fetchCalls).toBe(1);
    const scheduled = timers.handler;
    expect(scheduled).toBeTypeOf("function");
    await running.shutdown("SIGTERM");
    expect(timers.cleared).toBe(true);

    // stop 之后即使残留 handler 被误触也不再读 Paddle。
    clock += 2 * 60_000;
    scheduled?.();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(fetchCalls).toBe(1);
  });
});
