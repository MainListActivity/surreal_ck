import { startWorkspaceUpgradeRetry } from "./db/workspace-upgrade-retry";
import { upgradeHoldSupported } from "./workspaces/upgrade-hold";
import { reserveEnabled, startReserveWorker } from "./workspaces/workspace-reserve";
import { closeConnectionAfterResponse, drainServer } from "./http-shutdown";
import { employeeDrainBudget, type ShutdownStage } from "./process-shutdown";
import { createApp } from "./app";
import { env } from "./env";
import { startPaddleBillingCountryBackfill } from "./billing/paddle-billing-country";
import { startSandboxChargeAuditLoop } from "./billing/paddle-sandbox-charge-audit";
import { startPaddleChargebackAlertLoop } from "./billing/paddle-chargeback";
import { startPaddleCheckoutRecoveryLoop } from "./billing/paddle-checkout-recovery";
import { startPaddleCheckoutReturnProbeLoop } from "./billing/paddle-checkout-return-probe";
import { startPaddleReconciliationLoop } from "./billing/paddle-reconciliation";
import { startPaddleRevokedRenewalWatch } from "./billing/paddle-revoked-renewal";
import { startPaddlePeriodEndChangeLoop } from "./billing/paddle-period-end-change";
import { startPaddleLicenseReminders } from "./delivery/license-reminders";
import { checkRootConnection, closeRootConnection, createRootSessionSource, getRootDatabaseSession, initRootConnection, removeRootWorkspaceDatabase, withPinnedRootDatabaseSession, withRootDatabaseSessions } from "./db/root-connection";
import { closeStreamsForRestart } from "./stream-restart";
import { flushSharedHttpLog } from "./middleware/logger";
import { closeHealthProbe, initHealthProbe } from "./db/health-probe";
import { ensureSystemSchema, type EnsureSystemSchemaOptions } from "./db/system-schema";
import type { StartupMigrationLease } from "./db/startup-migration-lease";
import { withStartupMigrationReadiness, startupMigrationBudget, startupMigrationProgressReader, StartupMigrationReadinessError } from "./db/startup-migration-readiness";
import { closeRootSessionBounded } from "./db/root-session-pool";
import { ensurePlatformContentSchema, type EnsurePlatformContentSchemaOptions } from "./content/schema";
import { assertLegacyContentMigrated } from "./content/migrate-legacy";
import { reconcileCitationResolutions } from "./content/citation-resolution";
import { initContentPublisherSession, closeContentPublisherSession, contentPublisherQuery } from "./content/publisher-session";
import { initContentProjectionSession, closeContentProjectionSession } from "./content/reader-session";
import { assertContentReaderAccessReady, defineContentReaderAccess } from "./content/reader-access";
import { assertSystemAdminsReady, seedSystemAdmins } from "./db/system-admin-seed";
import { assertPlatformOperatorsReady, seedPlatformOperators } from "./db/platform-operator-seed";
import { assertQuotaPlansReady, seedQuotaPlans } from "./db/quota-plan-seed";
import { migrateAllWorkspaces } from "./db/migration-runner";
import { retryAtomicConflict } from "./db/atomic-conflict-retry";
import { startReconcileLoop, type ReconcileLoopHandle } from "./db/reconciler";
import { startNativeMeetingGc } from "./db/native-meeting-gc";
import { startLegalRetention } from "./db/legal-retention";
import { assertSelfHostedLicense } from "./self-host/license";
import { runFailedTestKitInvitationReaper, runTestSubjectReaper, type TestSubjectReaperDeps } from "./test-subjects/reaper";
import { purgeResidueAlertsEnabled, runPurgeResiduePatrol } from "./test-subjects/purge-residue-patrol";
import { runMonitorSubjectRenewal } from "./test-kit/monitor-renewal";
import { runDailyTestKitExpiry } from "./test-kit/expiry-job";
import { createTestKitTimerGuard } from "./test-kit/timer-guard";
import { parseExpiryHolds, protectionFingerprint } from "./test-kit/expiry-plan";
import { deliverCompanyOpsAlert } from "./ops-alert/ops-alert";
import { createIdpAdminClientFromEnv, createIdpDisableUser, createIdpProvisionCancellation } from "./invitations/idp-admin-client";
import { createPlatformSecretStore } from "./platform/secret-store";
import { startFunnelLoop, type FunnelLoopHandle } from "./funnel/loop";
import {
  NativeQuotaStartupGateError,
  probeNativeQuotaHttp,
  verifyNativeQuotaRootHandshake,
} from "./db/native-quota/startup-gate";
import { startEmployeeReconciler, type EmployeeReconcilerHandle } from "../ai/office/employee-reconciler";
import {
  startEmployeeSupervision,
  stopEmployeeRuntime,
  stopEmployeeTriggerRuntime,
} from "../ai/office/employee-service";
import {
  startNativeQuotaRuntime,
  type NativeQuotaRuntimeHandle,
} from "./quota/runtime";
import { startAttachmentReconciliation } from "./claims-portal/attachment-reconciliation";
import { startProvisioningConvergence } from "./workspaces/provisioning-convergence";
import { logMemoryProfile, memoryProfileEnabled } from "./memory-profile";
import { startInvitationConvergence } from "./invitations/invitation-convergence";
import { waitForStartupDb } from "./db/startup-db-wait";
import { startupPhase } from "./startup-state";

type AppLike = {
  fetch: ReturnType<typeof createApp>["fetch"];
  /** Bun WS handler 由 createApp 挂载，供 Bun.serve 升级应用的 WebSocket 路由。 */
  websocket?: ReturnType<typeof createApp>["websocket"];
  startTrialJobWorker?: ReturnType<typeof createApp>["startTrialJobWorker"];
  startInvitationRecovery?: ReturnType<typeof createApp>["startInvitationRecovery"];
  startMeetingSettlementPatrol?: ReturnType<typeof createApp>["startMeetingSettlementPatrol"];
  startMeetingRecovery?: ReturnType<typeof createApp>["startMeetingRecovery"];
};

type ServerHandle = {
  stop(closeActiveConnections?: boolean): void | Promise<void>;
};

export type StartServerDeps = {
  host?: string;
  port?: number;
  envName?: string;
  /** off：只对外服务 HTTP，不启动任何后台循环（发布桥接进程用，见 production-release runbook）。 */
  backgroundWorkers?: boolean;
  /** 关停时等待在途请求结束的上限；超时后强制断开，再关闭数据库连接。 */
  shutdownDrainMs?: number;
  probeNativeQuotaHttp?: () => Promise<unknown>;
  initRootConnection?: () => Promise<void>;
  /** 启动等待环内的根连接实测；test 环境默认不探测（连接层整体被 mock）。 */
  checkRootConnection?: (timeoutMs?: number) => Promise<boolean>;
  /** /health 专用探测连接；test 环境默认不建立（探针断开即 /health 如实 down）。 */
  initHealthProbe?: () => Promise<void>;
  verifyNativeQuotaRootHandshake?: () => Promise<unknown>;
  ensureSystemSchema?: (options?: EnsureSystemSchemaOptions) => Promise<unknown>;
  ensurePlatformContentSchema?: (options?: EnsurePlatformContentSchemaOptions) => Promise<unknown>;
  assertLegacyContentMigrated?: () => Promise<unknown>;
  verifyLegacyContentCopy?: () => Promise<unknown>;
  initContentPublisherSession?: () => Promise<unknown>;
  initContentProjectionSession?: () => Promise<unknown>;
  defineContentReaderAccess?: () => Promise<unknown>;
  reconcileCitationResolutions?: () => Promise<unknown>;
  seedSystemAdmins?: () => Promise<unknown>;
  seedPlatformOperators?: () => Promise<unknown>;
  seedQuotaPlans?: () => Promise<unknown>;
  migrateAllWorkspaces?: () => Promise<unknown>;
  /** Test seam: drive the startup migration barrier with isolated dependencies. */
  runStartupMigration?: (migrate: (lease?: StartupMigrationLease) => Promise<void>) => Promise<void>;
  createApp?: () => AppLike;
  serve?: (options: {
    hostname: string;
    port: number;
    fetch: AppLike["fetch"];
    websocket?: AppLike["websocket"];
    reusePort?: boolean;
  }) => ServerHandle;
  startReconcileLoop?: () => ReconcileLoopHandle;
  /** 漏斗埋点聚合心跳（任务 d70c3748）；test 环境默认不启动。 */
  startFunnelLoop?: () => FunnelLoopHandle;
  startPaddleReconciliation?: () => ReturnType<typeof startPaddleReconciliationLoop>;
  startPaddleBillingCountry?: () => ReturnType<typeof startPaddleBillingCountryBackfill>;
  startPaddlePeriodEndChange?: () => ReturnType<typeof startPaddlePeriodEndChangeLoop>;
  /** 退款/拒付撤权后仍续费的巡检；test / 私有部署默认不启动。 */
  startPaddleRevokedRenewalWatch?: () => ReturnType<typeof startPaddleRevokedRenewalWatch>;
  startQuotaRuntime?: () => NativeQuotaRuntimeHandle;
  /** 办公室触发恢复与每日债权提醒；test 环境默认不启动。 */
  startEmployeeReconciler?: () => EmployeeReconcilerHandle;
  startTestSubjectReaper?: () => { stop(): void };
  startProvisioningConvergence?: () => { stop(): void };
  startInvitationConvergence?: () => { stop(): void };
  closeRootConnection?: () => Promise<void>;
  closeHealthProbe?: () => Promise<void>;
  closeContentPublisherSession?: () => Promise<void>;
  closeContentProjectionSession?: () => Promise<void>;
};

export type RunningServer = {
  server: ServerHandle;
  shutdown(signal: string, stage?: (name: ShutdownStage) => void): Promise<void>;
};

export async function startServer(deps: StartServerDeps = {}): Promise<RunningServer> {
  const startupStartedAt = performance.now();
  const host = deps.host ?? env.HOST;
  const port = deps.port ?? env.PORT;
  const envName = deps.envName ?? env.NODE_ENV;
  const selfHosted = env.DEPLOYMENT_MODE === "self-host";
  if (selfHosted) await assertSelfHostedLicense();
  const backgroundWorkers = deps.backgroundWorkers ?? env.SERVER_BACKGROUND_WORKERS === "on";
  const shutdownDrainMs = deps.shutdownDrainMs ?? env.SERVER_SHUTDOWN_DRAIN_MS;
  const probeNativeQuota = deps.probeNativeQuotaHttp
    ?? (() => probeNativeQuotaHttp({ production: envName === "production" }));
  const initRoot = deps.initRootConnection ?? initRootConnection;
  const verifyNativeQuota = deps.verifyNativeQuotaRootHandshake
    ?? verifyNativeQuotaRootHandshake;
  const ensureSchema = deps.ensureSystemSchema
    ?? ((options?: EnsureSystemSchemaOptions) => ensureSystemSchema(undefined, options));
  const ensureContentSchema = deps.ensurePlatformContentSchema
    ?? (envName === "test" ? async () => undefined : (options?: EnsurePlatformContentSchemaOptions) => ensurePlatformContentSchema(undefined, options));
  const assertContentMigrated = deps.assertLegacyContentMigrated
    ?? (envName === "test" ? async () => undefined : async () => {
      await assertLegacyContentMigrated(
        await getRootDatabaseSession("_system"),
        await getRootDatabaseSession(env.CONTENT_DATABASE),
        { deepVerify: false },
      );
    });
  // 逐行比对耗时较长，用独占会话，避免共享池按 LRU 回收正在使用的会话。
  const verifyContentCopy = deps.verifyLegacyContentCopy
    ?? (envName === "test" ? async () => undefined : () => withRootDatabaseSessions(async (get) => {
      await assertLegacyContentMigrated(
        await get("_system", env.SURREAL_NS),
        await get(env.CONTENT_DATABASE, env.SURREAL_NS),
      );
    }));
  const initPublisher = deps.initContentPublisherSession
    ?? (envName === "test" ? async () => undefined : initContentPublisherSession);
  const initProjection = deps.initContentProjectionSession
    ?? (envName === "test" ? async () => undefined : initContentProjectionSession);
  const defineReader = deps.defineContentReaderAccess
    ?? (envName === "test" ? async () => undefined : async () => defineContentReaderAccess(
      await getRootDatabaseSession(env.CONTENT_DATABASE),
      { jwksUrl: env.OIDC_JWKS_URL, issuer: env.OIDC_ISSUER, audience: env.OIDC_AUDIENCE },
    ));
  const reconcileContentCitations = deps.reconcileCitationResolutions
    ?? (envName === "test"
      ? async () => undefined
      : () => reconcileCitationResolutions(contentPublisherQuery));
  const seedAdmins = deps.seedSystemAdmins ?? seedSystemAdmins;
  const seedOperators = deps.seedPlatformOperators
    ?? (envName === "test" ? async () => undefined : seedPlatformOperators);
  const seedPlans = deps.seedQuotaPlans ?? seedQuotaPlans;
  const migrateWorkspaces = deps.migrateAllWorkspaces ?? migrateAllWorkspaces;
  const makeApp = deps.createApp ?? createApp;
  const serve =
    deps.serve ??
    ((options: { hostname: string; port: number; fetch: AppLike["fetch"] }) =>
      Bun.serve(options as Parameters<typeof Bun.serve>[0]));
  const startReconcile = deps.startReconcileLoop ?? startReconcileLoop;
  const startFunnel = deps.startFunnelLoop
    ?? (envName === "test" || selfHosted ? () => ({ stop() {} }) : startFunnelLoop);
  const startPaddleReconciliation = deps.startPaddleReconciliation ?? (() => envName === "test" || selfHosted ? undefined
    : startPaddleReconciliationLoop({
      environment: env.PADDLE_ENVIRONMENT,
      apiKey: env.PADDLE_API_KEY,
      webhookSecret: env.PADDLE_WEBHOOK_SECRET,
      recoveryWebhookUrl: env.PADDLE_FIRST_PAYMENT_RECOVERY_WEBHOOK_URL,
      liveAutoProvision: env.PADDLE_LIVE_AUTO_PROVISION,
    }));
  const startPaddleBillingCountry = deps.startPaddleBillingCountry ?? (() => envName === "test" ? undefined
    : startPaddleBillingCountryBackfill({ environment: env.PADDLE_ENVIRONMENT, apiKey: env.PADDLE_API_KEY }));
  const startPaddlePeriodEndChange = deps.startPaddlePeriodEndChange ?? (() => envName === "test" || selfHosted ? undefined
    : startPaddlePeriodEndChangeLoop({ environment: env.PADDLE_ENVIRONMENT, apiKey: env.PADDLE_API_KEY }));
  // test 默认不启动；私有部署由下方调用点的 !selfHosted 闸门挡住（便于单测注入）。
  const startRevokedRenewalWatch = deps.startPaddleRevokedRenewalWatch ?? (() => envName === "test"
    ? undefined
    : startPaddleRevokedRenewalWatch());
  const startQuota = deps.startQuotaRuntime
    ?? (envName === "test"
      ? () => ({ stop() {} })
      : startNativeQuotaRuntime);
  const startEmployeeReconcile = deps.startEmployeeReconciler
    ?? (envName === "test" ? () => ({ async stop() {} }) : startEmployeeReconciler);
  const startReaper = deps.startTestSubjectReaper
    ?? (envName === "test" || selfHosted ? () => ({ stop() {} }) : () => {
        // 测试主体清理心跳：每轮扫到期 workspace/test_subject，失败只告警。
        const intervalMs = env.TEST_SUBJECT_REAPER_INTERVAL_SEC * 1000;
        let stopped = false;
        const cancelIdpProvision = createIdpProvisionCancellation(createIdpAdminClientFromEnv({
          secretStore: createPlatformSecretStore(env.PLATFORM_SECRET_KEY),
        }));
        const tick = async (sweep: (deps: TestSubjectReaperDeps) => Promise<unknown>) => {
          try {
            await sweep({
              systemDb: {
                async query(sql, params) {
                  return (await getRootDatabaseSession("_system")).query(sql, params);
                },
              },
              dropDatabase: removeRootWorkspaceDatabase,
              disableIdpUser: createIdpDisableUser(createIdpAdminClientFromEnv({
                secretStore: createPlatformSecretStore(env.PLATFORM_SECRET_KEY),
              })),
              cancelIdpProvision,
              protectedEmails: env.TEST_KIT_PROTECTED_EMAILS,
            });
          } catch (cause) {
            console.error("[test-subject-reaper] sweep failed; retry next tick", {
              message: cause instanceof Error ? cause.message : String(cause),
            });
          }
        };
        const sharedTimerGuard = createTestKitTimerGuard((event, fields) => {
          console.info("[test-kit-reaper] timer guard", { event, ...fields });
        });
        const expire = () => {
          void sharedTimerGuard.run("expiry", async () => {
            await tick(runTestSubjectReaper);
            if (purgeResidueAlertsEnabled(process.env.TEST_KIT_PURGE_RESIDUE_ALERTS)) await tick(runPurgeResiduePatrol);
          });
        };
        let cleaning = false;
        const cleanup = async () => {
          if (cleaning) return;
          cleaning = true;
          try { await tick(runFailedTestKitInvitationReaper); } finally { cleaning = false; }
        };
        // 登记监控主体与受保护夹具确定性续期（服务端续期，不依赖任何人或 AI）——
        // 距到期不足 15 天自动续 30 天，失败走公司 ops_alert。每小时一轮。
        const monitorSubjects = env.TEST_KIT_MONITOR_SUBJECTS ?? [];
        const renewTick = async () => {
          if (monitorSubjects.length === 0 && (env.TEST_KIT_PROTECTED_EMAILS ?? []).length === 0) return;
          await sharedTimerGuard.run("monitor-renewal", async () => {
            try {
              await runMonitorSubjectRenewal({
                systemDb: {
                  async query(sql, params) {
                    return (await getRootDatabaseSession("_system")).query(sql, params);
                  },
                },
                subjects: monitorSubjects,
                protectedEmails: env.TEST_KIT_PROTECTED_EMAILS,
              });
            } catch (cause) {
              console.error("[monitor-renewal] tick failed; retry next tick", {
                message: cause instanceof Error ? cause.message : String(cause),
              });
            }
          });
        };
        // 不在旧的 6h 告警扫描里执行删除。未批准：无定时器、无计数、无认领、无 IdP 请求。
        let busyExpiry = false;
        const daily = async () => {
          if (stopped || busyExpiry || env.TEST_KIT_EXPIRY_MODE !== "approved") return;
          busyExpiry = true;
          try {
            const protectedSlugs=parseExpiryHolds(env.TEST_KIT_EXPIRY_PROTECTED_SLUGS);
            const protectedEmails=env.TEST_KIT_PROTECTED_EMAILS ?? [],protectedSubjects=env.TEST_KIT_MONITOR_SUBJECTS ?? [];
            if (!protectedSlugs.length || protectionFingerprint({protectedSlugs,protectedEmails,protectedSubjects})!==env.TEST_KIT_EXPIRY_APPROVED_HOLDS_SHA256)
              throw new Error("expiry_protection_not_reviewed");
            const source=createIdpAdminClientFromEnv({secretStore:createPlatformSecretStore(env.PLATFORM_SECRET_KEY)});
            const idp=await source();
            await withPinnedRootDatabaseSession("_system", env.SURREAL_NS, db => runDailyTestKitExpiry({enabled:true,now:new Date(),db,wsDb:getRootDatabaseSession,
              dropDatabase:removeRootWorkspaceDatabase,protectedSlugs,protectedEmails,protectedSubjects,
              idp:async (id,write)=>{if (!idp) throw new Error("idp_unavailable");return idp.testKitExpiry(id,write);}}));
          } catch {
            try { await deliverCompanyOpsAlert({key:"test-kit-expiry-v1:"+new Date().toISOString().slice(0,10),
              title:"测试物料到期清理或其告警未完成",severity:"warning",detail:{count:1,kind:"processing"}}); }
            catch { console.error("[test-kit-expiry] company alarm unavailable"); }
          } finally { busyExpiry=false; }
        };
        // Aligned to UTC day by durable DB claim, not process lifetime. Hourly check also catches a missed midnight.
        const dailyTimer=env.TEST_KIT_EXPIRY_MODE==="approved" ? setInterval(()=>{void daily();},3600000) : undefined;
        if (dailyTimer) void daily();
        expire();
        void cleanup();
        void renewTick();
        const timer = setInterval(expire, intervalMs);
        const cleanupTimer = setInterval(() => { void cleanup(); }, 60_000);
        const renewTimer = setInterval(() => { void renewTick(); }, 3600_000);
        return { stop: () => {
          if (stopped) return;
          stopped = true;
          clearInterval(timer);
          clearInterval(cleanupTimer);
          clearInterval(renewTimer);
          if (dailyTimer) clearInterval(dailyTimer);
        } };
      });
  const startConvergence = deps.startProvisioningConvergence
    ?? (envName === "test" ? () => ({ stop() {} }) : startProvisioningConvergence);
  const startInviteConvergence = deps.startInvitationConvergence
    ?? (envName === "test" ? () => ({ stop() {} }) : startInvitationConvergence);
  const closeRoot = deps.closeRootConnection ?? closeRootConnection;
  const initProbe = deps.initHealthProbe
    ?? (envName === "test" ? async () => undefined : initHealthProbe);
  const closeProbe = deps.closeHealthProbe ?? closeHealthProbe;

  logMemoryProfile("startup-begin", true);
  const memoryProfileTimer = memoryProfileEnabled()
    ? setInterval(() => logMemoryProfile("runtime"), env.STARTUP_MEMORY_PROFILE_INTERVAL_MS)
    : undefined;
  memoryProfileTimer?.unref();

  // 监听分两种路径：db 首轮即就绪（正常启动与发布激活的绝对多数）走原时序——
  // boot 完成后才绑定端口，Caddy 被动回退到桥接的激活语义零变化；只有首轮确认
  // db 不可达、进入退避等待时才提前监听，等待期 /health 如实 503
  // （starting/db-unreachable），其余 API 一律 503 + Retry-After——对外是可编排
  // 的明确信号，而不是连接拒绝、502 或挂起。
  startupPhase.current = "booting";
  const app = makeApp();
  // 私有 HTTP/1.1 上游可能仍复用已与旧 PID 建立的 socket。stop() 只停新连接，
  // 不足以令反代放弃这些旧 keep-alive；在写回应答时才判断，以覆盖 SIGTERM 前已开始的请求。
  let drainingHttp = false;
  const gatedFetch: typeof app.fetch = async (request, server) => {
    if (startupPhase.current !== "ready") {
      const path = new URL(request.url).pathname;
      if (path !== "/health" && path !== "/api/health") {
        return Promise.resolve(new Response(JSON.stringify({
          error: "starting",
          reason: startupPhase.current === "db-waiting" ? "db-unreachable" : "booting",
        }), {
          status: 503,
          headers: { "content-type": "application/json", "retry-after": "5" },
        }));
      }
    }
    const response = await app.fetch(request, server);
    // Bun WebSocket 升级路径可能不返回 Response；101/已升级流仍由原注册表关闭。
    return drainingHttp && response && response.status >= 200
      ? closeConnectionAfterResponse(response)
      : response;
  };
  let server: ServerHandle | undefined;
  const startListening = () => {
    if (server) return;
    // SO_REUSEPORT：发布激活时新旧进程同端口并存，内核按流分发新连接，
    // 旧进程排空退出期间新进程已可服务——外部零 5xx 交接的应用侧前提。
    // test 环境关闭：测试用固定端口，reusePort 会让残留进程静默分流、掩盖端口泄漏。
    const reusePort = envName !== "test";
    server = serve({
      hostname: host,
      port,
      fetch: gatedFetch,
      websocket: app.websocket,
      reusePort,
    });
    // 发布运维核对口径：日志行确认本进程是否处于同端口交接能力态。
    console.info("[server] listening", { host, port, env: envName, backgroundWorkers, reusePort });
  };
  // 监听已建立后的任何硬失败（不兼容退出、boot 步骤失败）：先停监听再抛出，
  // 进程退出之外的调用方（测试/harness）不会漏端口。
  const stopServerQuietly = () => {
    if (!server) return;
    try {
      void server.stop(true);
    } catch {
      // stop 失败不掩盖原始启动失败。
    }
  };

  // db 不可达不退出：指数退避原地等待（1s 起封顶 15s，无总时长上限），
  // db 就绪后再走后续启动步骤；能力不兼容（错的版本/配额契约不符）仍硬失败退出。
  let rootConnectionAttempted = false;
  try {
    const checkRoot = deps.checkRootConnection
      ?? (envName === "test" ? async () => true : checkRootConnection);
    await waitForStartupDb({
      probe: probeNativeQuota,
      initRoot: async () => {
        rootConnectionAttempted = true;
        await initRoot();
      },
      checkRoot,
      verify: verifyNativeQuota,
      beforeFirstRetry: () => {
        startupPhase.current = "db-waiting";
        startListening();
      },
    });
    logMemoryProfile("native-quota-gate", true);
  } catch (cause) {
    if (rootConnectionAttempted) {
      try {
        await closeRoot();
      } catch (closeCause) {
        console.error("[server] failed to close root after native quota gate failure", {
          message: closeCause instanceof Error ? closeCause.message : String(closeCause),
        });
      }
    }
    if (cause instanceof NativeQuotaStartupGateError) {
      console.error("[server] native quota startup gate rejected this deployment", {
        stage: cause.stage,
        code: cause.diagnosticCode,
        diagnostics: cause.diagnostics,
      });
    }
    stopServerQuietly();
    throw cause;
  }
  startupPhase.current = "booting";
  // /health 专用探测连接：init 失败不阻塞启动（root 已证明 DB 可达），
  // 既有自动重连兜底；连接真正断开期间 /health 如实 down。
  try {
    await initProbe();
  } catch (cause) {
    console.error("[server] health probe connection init failed; relying on auto-reconnect", {
      message: cause instanceof Error ? cause.message : String(cause),
    });
  }
  try {
    const migrate = async (lease?: StartupMigrationLease) => {
      await bootStep("system-schema", () => ensureSchema({ leaseOwner: lease?.owner }));
      await bootStep("content-schema", () => ensureContentSchema({ leaseOwner: lease?.owner }));
      await bootStep("content-migrated", assertContentMigrated);
      await bootStep("content-publisher", initPublisher);
      await bootStep("content-reader", defineReader);
      await bootStep("content-projection", initProjection);
      await bootStep("seed-admins", seedAdmins);
      await bootStep("seed-operators", seedOperators);
      await bootStep("seed-plans", seedPlans);
      await bootStep("workspace-migrations", migrateWorkspaces);
    };
    if (envName === "test") {
      if (deps.runStartupMigration) await deps.runStartupMigration(migrate);
      else await migrate();
    } else {
      await withRootDatabaseSessions(async (get) => withStartupMigrationReadiness(
        await get("_system", env.SURREAL_NS),
        migrate,
        async (signal) => {
          const readinessStep = async (step: string, run: () => Promise<unknown>) => {
            signal.throwIfAborted();
            await bootStep(step, run);
            signal.throwIfAborted();
          };
          try {
            await readinessStep("system-schema", async () => ensureSystemSchema(
              await get("_system", env.SURREAL_NS), { readinessOnly: true },
            ));
            await readinessStep("seed-admins-ready", async () => assertSystemAdminsReady(await get("_system", env.SURREAL_NS)));
            await readinessStep("seed-operators-ready", async () => assertPlatformOperatorsReady(await get("_system", env.SURREAL_NS)));
            await readinessStep("seed-plans-ready", () => assertQuotaPlansReady({ getDbSession: get }));
            await readinessStep("content-schema", () => ensurePlatformContentSchema(undefined, { readinessOnly: true }));
            await readinessStep("content-migrated", assertContentMigrated);
            await readinessStep("content-reader-ready", async () => assertContentReaderAccessReady(
              await get(env.CONTENT_DATABASE, env.SURREAL_NS),
              { jwksUrl: env.OIDC_JWKS_URL, issuer: env.OIDC_ISSUER, audience: env.OIDC_AUDIENCE },
            ));
            await readinessStep("workspace-migrations", () => migrateAllWorkspaces(undefined, { readinessOnly: true }));
            await readinessStep("content-publisher", deps.initContentPublisherSession
              ?? (() => initContentPublisherSession({ readinessOnly: true })));
            await readinessStep("content-projection", deps.initContentProjectionSession
              ?? (() => initContentProjectionSession({ readinessOnly: true })));
          } finally {
            // Read-only operations may settle after the deadline. Never enter a
            // subsequent step, and close any publisher/projection session opened
            // late in this process rather than allowing a late readiness result.
            if (signal.aborted) await Promise.allSettled([
              (deps.closeContentPublisherSession ?? closeContentPublisherSession)(),
              (deps.closeContentProjectionSession ?? closeContentProjectionSession)(),
            ]);
          }
        },
        {
          ...startupMigrationBudget(startupStartedAt, selfHosted),
          readProgress: startupMigrationProgressReader(
            signal => createRootSessionSource().newSession(signal), env.SURREAL_NS, env.CONTENT_DATABASE, closeRootSessionBounded,
          ),
        },
      ));
    }
  } catch (cause) {
    stopServerQuietly();
    if (cause instanceof StartupMigrationReadinessError) {
      console.error("[server] startup migration waiting failed", { reason: cause.reason, message: cause.message });
      // The observer owns no migration lease. On failure close only this origin's
      // startup sessions; do not clear another instance's lease or serve traffic.
      await Promise.allSettled([
        (deps.closeContentPublisherSession ?? closeContentPublisherSession)(),
        (deps.closeContentProjectionSession ?? closeContentProjectionSession)(),
        closeProbe(), closeRoot(),
      ]);
    }
    throw cause;
  }

  let quotaRuntime: NativeQuotaRuntimeHandle;
  try {
    quotaRuntime = backgroundWorkers ? startQuota() : { stop() {} };
    logMemoryProfile("quota-runtime-started", true);
  } catch (cause) {
    try {
      await closeRoot();
    } catch (closeCause) {
      console.error("[server] failed to close root after quota runtime failure", {
        message: closeCause instanceof Error ? closeCause.message : String(closeCause),
      });
    }
    console.error("[server] failed to start native quota runtime; refusing traffic", {
      message: cause instanceof Error ? cause.message : String(cause),
    });
    stopServerQuietly();
    throw cause;
  }

  // 数据库与 schema 已就绪：立即恢复重启前的会议，桥接进程同样需要。开闸前最多等 1 秒，
  // 让正常情况下首个入会请求就能成功；更慢或失败时不拖住启动，后台继续重试，期间准入 503。
  const meetingRecovery = app.startMeetingRecovery?.();
  if (meetingRecovery) await Promise.race([meetingRecovery.settled, Bun.sleep(1000)]);

  // 全部 boot 步骤与 quota runtime 完成——正常路径在此绑定端口（原监听点，
  // 语义不变）；db 等待路径已提前监听，startListening 是空操作，仅翻转开闸。
  startListening();
  startupPhase.current = "ready";
  const activeServer = server as ServerHandle;
  const nativeMeetingGc = envName === "test" || !backgroundWorkers ? undefined : startNativeMeetingGc();

  logMemoryProfile("listening", true);

  const legalRetention = envName !== "test" && !selfHosted && backgroundWorkers ? startLegalRetention() : undefined;
  const licenseReminders = envName !== "test" && !selfHosted && backgroundWorkers ? startPaddleLicenseReminders() : undefined;
  const chargebackAlerts = envName !== "test" && !selfHosted && backgroundWorkers ? startPaddleChargebackAlertLoop() : undefined;
  const checkoutRecovery = envName !== "test" && !selfHosted && backgroundWorkers ? startPaddleCheckoutRecoveryLoop() : undefined;
  const checkoutReturnProbe = envName !== "test" && !selfHosted && backgroundWorkers ? startPaddleCheckoutReturnProbeLoop() : undefined;
  const revokedRenewalWatch = !selfHosted && backgroundWorkers ? startRevokedRenewalWatch() : undefined;
  const sandboxChargeAudit = envName !== "test" && !selfHosted && backgroundWorkers
    ? startSandboxChargeAuditLoop({ environment: env.PADDLE_ENVIRONMENT, apiKey: env.PADDLE_API_KEY })
    : undefined;
  const handles = backgroundWorkers ? startBackgroundWorkers() : {};
  logMemoryProfile("background-workers-started", true);
  const stopMeetingSettlementPatrol = backgroundWorkers ? app.startMeetingSettlementPatrol?.() : undefined;
  const trialJobWorker = backgroundWorkers && !selfHosted ? app.startTrialJobWorker?.() : undefined;
  const testKitRecovery = backgroundWorkers && !selfHosted && envName !== "test" ? app.startInvitationRecovery?.() : undefined;
  const attachmentReconciliation = backgroundWorkers && envName !== "test" ? startAttachmentReconciliation() : undefined;
  const reserveWorker = backgroundWorkers && !selfHosted && envName !== "test" && reserveEnabled() ? startReserveWorker() : undefined;
  const upgradeRetry = backgroundWorkers && envName !== "test" && upgradeHoldSupported() ? startWorkspaceUpgradeRetry() : undefined;
  const provisioningConvergence = backgroundWorkers ? startConvergence() : undefined;
  const invitationConvergence = backgroundWorkers ? startInviteConvergence() : undefined;
  // 引用解析校对是可重放的派生数据，扫描全部引用需数分钟：放到监听之后由正式进程后台跑，桥接进程不跑。
  const citationReconcile = backgroundWorkers ? runCitationReconcile() : undefined;
  // 旧内容逐行比对同理：启动前只检查迁移标记，完整比对由正式进程监听后后台跑。
  const contentCopyAudit = backgroundWorkers
    ? runAfterListen("content-copy-audit", async () => {
      if (citationReconcile) await citationReconcile.done;
      await verifyContentCopy();
    })
    : undefined;
  const { reconcileLoop, funnelLoop, paddleReconciliation, paddleBillingCountry, paddlePeriodEndChange, testSubjectReaper, employeeReconciler } = handles;

  return {
    server: activeServer,
    async shutdown(signal: string, stage: (name: ShutdownStage) => void = () => {}): Promise<void> {
      drainingHttp = true;
      const started = performance.now();
      if (memoryProfileTimer) clearInterval(memoryProfileTimer);
      console.info("[server] shutting down", { signal });
      flushSharedHttpLog();
      // 先以 1012 主动关闭存活流式连接：客户端立即重连（发布期间落到桥接），
      // 而不是挂到 drain 超时后被强制断开。帧带游标可续传，关闭无损。
      const closedStreams = closeStreamsForRestart();
      if (closedStreams > 0) console.info("[server] streams closed for restart", { count: closedStreams });
      // 再停监听并排空在途请求，再停后台循环、关数据库连接：关停窗口内的请求不会撞上已关闭的 root。
      stage("http-drain");
      const finishHttp = await drainServer(activeServer, Math.min(shutdownDrainMs, 10_000), stage);
      stage("workers");
      trialJobWorker?.stop();
      testKitRecovery?.stop();
      attachmentReconciliation?.stop();
      reserveWorker?.stop();
      provisioningConvergence?.stop();
      invitationConvergence?.stop();
      reconcileLoop?.stop();
      funnelLoop?.stop();
      paddleReconciliation?.stop();
      paddleBillingCountry?.stop();
      paddlePeriodEndChange?.stop();
      chargebackAlerts?.stop();
      checkoutRecovery?.stop();
      checkoutReturnProbe?.stop();
      revokedRenewalWatch?.stop();
      await sandboxChargeAudit?.stop();
      stage("license");
      await licenseReminders?.stop();
      await upgradeRetry?.stop();
      stage("meeting-gc");
      await meetingRecovery?.stop();
      await stopMeetingSettlementPatrol?.();
      await nativeMeetingGc?.stop();
      quotaRuntime.stop();
      testSubjectReaper?.stop();
      legalRetention?.stop();
      if (backgroundWorkers) {
        stage("leases");
        await Promise.all([
          employeeReconciler?.stop(),
          stopEmployeeTriggerRuntime({
            deadlineMs: employeeDrainBudget(
              performance.now() - started,
              env.EMPLOYEE_RUNTIME_SHUTDOWN_DEADLINE_MS,
              env.EMPLOYEE_SHUTDOWN_ABORT_GRACE_MS,
            ),
          }),
        ]);
        stage("employees");
        await stopEmployeeRuntime();
      }
      citationReconcile?.abandon();
      contentCopyAudit?.abandon();
      stage("publisher");
      await (deps.closeContentPublisherSession ?? closeContentPublisherSession)();
      stage("projection");
      await (deps.closeContentProjectionSession ?? closeContentProjectionSession)();
      stage("probe");
      await closeProbe();
      stage("root");
      await closeRoot();
      finishHttp?.();
    },
  };

  async function bootStep(step: string, run: () => Promise<unknown>): Promise<void> {
    const startedAt = Date.now();
    // 启动步骤均幂等；发布桥接时与旧进程并发写同一批记录，事务冲突整步重试。
    await retryAtomicConflict(run);
    if (envName !== "test") console.info("[server] boot step", { step, durationMs: Date.now() - startedAt });
    logMemoryProfile(`boot:${step}`, true);
  }

  function runCitationReconcile(): { abandon(): void; done: Promise<void> } {
    let abandoned = false;
    const startedAt = Date.now();
    const done = reconcileContentCitations().then(
      (result) => {
        if (envName !== "test") {
          console.info("[platform-content] citation resolutions reconciled", { result, durationMs: Date.now() - startedAt });
        }
        logMemoryProfile("post:citation-reconcile", true);
      },
      (cause: unknown) => {
        if (abandoned) return;
        console.error("[platform-content] citation resolution reconciliation failed after startup", {
          message: cause instanceof Error ? cause.message : String(cause),
        });
      },
    );
    return { done, abandon: () => { abandoned = true; } };
  }

  function runAfterListen(step: string, run: () => Promise<unknown>): { abandon(): void } {
    let abandoned = false;
    const startedAt = Date.now();
    run().then(
      () => {
        if (envName !== "test") console.info("[server] post-listen step", { step, durationMs: Date.now() - startedAt });
        logMemoryProfile(`post:${step}`, true);
      },
      (cause: unknown) => {
        if (abandoned) return;
        console.error("[server] post-listen step failed", {
          step,
          message: cause instanceof Error ? cause.message : String(cause),
        });
      },
    );
    return { abandon: () => { abandoned = true; } };
  }

  function startBackgroundWorkers(): BackgroundWorkerHandles {
    const paddleReconciliation = startPaddleReconciliation();
    const paddleBillingCountry = startPaddleBillingCountry();
    const paddlePeriodEndChange = startPaddlePeriodEndChange();
    // 校对心跳不阻塞 boot：启动失败只告警，server 照常对外服务（下次重启再试）。
    let reconcileLoop: ReconcileLoopHandle | undefined;
    try {
      reconcileLoop = startReconcile();
    } catch (cause) {
      console.error("[server] failed to start reconcile heartbeat; continuing without it", {
        message: cause instanceof Error ? cause.message : String(cause),
      });
    }

    // 漏斗聚合心跳不阻塞 boot：失败只告警，下个周期重试。
    let funnelLoop: FunnelLoopHandle | undefined;
    try {
      funnelLoop = startFunnel();
    } catch (cause) {
      console.error("[server] failed to start funnel aggregation loop; continuing without it", {
        message: cause instanceof Error ? cause.message : String(cause),
      });
    }

    let testSubjectReaper: { stop(): void } | undefined;
    try {
      testSubjectReaper = startReaper();
    } catch (cause) {
      console.error("[server] failed to start test-subject reaper; continuing without it", {
        message: cause instanceof Error ? cause.message : String(cause),
      });
    }

    let employeeReconciler: EmployeeReconcilerHandle | undefined;
    try {
      employeeReconciler = startEmployeeReconcile();
    } catch (cause) {
      console.error("[server] failed to start employee reconciler; continuing without it", {
        message: cause instanceof Error ? cause.message : String(cause),
      });
    }

    // 虚拟员工 runtime 启动监督（VER06）：回装 secret 缓存 + 分批 reconcile
    // active 员工的孤儿触发；失败不阻塞对外服务，进度经运维端点可观测。
    void startEmployeeSupervision();

    return { reconcileLoop, funnelLoop, paddleReconciliation, paddleBillingCountry, paddlePeriodEndChange, testSubjectReaper, employeeReconciler };
  }
}

type BackgroundWorkerHandles = {
  reconcileLoop?: ReconcileLoopHandle;
  funnelLoop?: FunnelLoopHandle;
  paddleReconciliation?: ReturnType<typeof startPaddleReconciliationLoop>;
  paddleBillingCountry?: ReturnType<typeof startPaddleBillingCountryBackfill>;
  paddlePeriodEndChange?: ReturnType<typeof startPaddlePeriodEndChangeLoop>;
  testSubjectReaper?: { stop(): void };
  employeeReconciler?: EmployeeReconcilerHandle;
};
