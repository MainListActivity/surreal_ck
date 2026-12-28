import { createTrialRequestRoutes, trialRequestCors } from "./routes/trial-request";
import { createCspReportOpsRoutes, createCspReportRoutes } from "./routes/csp-report";
import { createPaddleCheckoutRoutes } from "./routes/paddle-checkout";
import { createPaddleReconciliationOpsRoutes } from "./routes/paddle-reconciliation-ops";
import { createPaddleWebhookRoutes } from "./routes/paddle-webhook";
import { createDeliveryOrderRoutes } from "./routes/delivery-orders";
import { createUpgradeProbeRoutes } from "./self-host/upgrade-probe";
import { evidenceAbandonReason, guardEvidenceWorkspace } from "./meeting/evidence-abandon";
import { createHostedTranscriptionQuotaFactory } from "./meeting/hosted-transcription-quota";
import { createTranscriptionQuotaMetrics } from "./meeting/transcription-quota-metrics";
import { workspaceDatabaseExists } from "./workspaces/workspace-exists";
import { TRIAL_PATH } from "@surreal-ck/shared/public-entry";
import { publicProtection } from "./public-entry/protection";
import { InternalAiStore } from "./internal-ai/store";
import { InternalAiGate } from "./internal-ai/gate";
import { CompanyStatusClient } from "./internal-ai/company-status";
import { InternalAiRegistration } from "./internal-ai/registration";
import { meteredDecision } from "./internal-ai/decision";
import { createOpsInternalAiRoutes } from "./routes/ops-internal-ai";
import { createInternalAiIdentityRoutes } from "./routes/internal-ai-identity";
import { ProTrialService } from "./workspaces/pro-trial";
import { SurrealTrialStore } from "./workspaces/pro-trial-store";
import { SurrealTrialJobStore } from "./workspaces/pro-trial-job-store";
import { ProTrialJobs } from "./workspaces/pro-trial-jobs";
import { deliverProTrial } from "./workspaces/pro-trial-delivery";
import { createProTrialRoutes } from "./routes/pro-trial";
import { Hono } from "hono";
import { handleError } from "./middleware/error";
import { requestLogger } from "./middleware/logger";
import { securityHeaders } from "./middleware/security-headers";
import { edgeObservabilityHeaders } from "./middleware/edge-observability";
import { healthRoutes } from "./routes/health";
import { createAiChatRoutes, type AiChatService, type CallerSessionFactory } from "./routes/ai-chat";
import { createAiStreamRoutes } from "./routes/ai-stream";
import { websocket } from "./websocket";
import type { SessionUser } from "@surreal-ck/shared";
import { ChatDeliveryStore, type DeliveryPlatformVerifier } from "./ai/delivery-store";
import { createDeliveryVerifierFactory } from "./ai/delivery-verify";
import { createAiChatService } from "./ai/chat-service";
import { createMastraRunner } from "./ai/assemble-mastra";
import { env } from "./env";
import { createTypeSafeDecisionModel } from "../ai/decision/model";
import { createInternalIdpRoutes } from "./routes/internal-idp";
import { createMemberRoutes } from "./routes/members";
import { createClaimsPortalRoutes } from "./routes/claims-portal";
import { ClaimsPortalService } from "./claims-portal/service";
import { ObserverAccess } from "./observer-portal/access";
import { createObserverPortalRoutes } from "./routes/observer-portal";
import { createCreditorAnnouncementRoutes } from "./routes/creditor-announcements";
import { createPublicAnnouncementReader } from "./creditor-announcements/public-reader";
import { createSessionRoutes } from "./routes/session";
import { createWorkspaceSelectionReceiptRoutes } from "./routes/workspace-selection-receipts";
import { createMeetingIceRoutes } from "./routes/meeting-ice";
import { createMeetingSfuRoutes, createPrivateMeetingSfu } from "./routes/meeting-sfu";
import { dailyRecording, finalizeDaily } from "./meeting/evidence-daily";
import { createMeetingRosterRoutes } from "./routes/meeting-roster";
import { configuredMeetingEvidence } from "./meeting/evidence-archive";
import { configuredTrackRecording } from "./meeting/evidence-recording";
import { RosterSettlementStore } from "./meeting/roster-settlement";
import { RosterMeetingService } from "./meeting/roster";
import { createMeetingV2Routes } from "./routes/meeting-v2";
import type { MeetingV2 } from "./routes/meeting-v2-state";
import type { PrivateMeetingSfu } from "./meeting/sfu";
import { createMeetingNotesRoutes } from "./routes/meeting-notes";
import { createWorkspaceRoutes } from "./routes/workspaces";
import { createWorkspaceBillingRoutes } from "./routes/workspace-billing";
import { createHostedTranscriptionUsageRoutes } from "./routes/hosted-transcription-usage";
import {
  createAuthRoutes,
  createOidcOpsBrowserProxyFromEnv,
  createOidcTokenExchangeFromEnv,
  type OidcOpsBrowserProxyOptions,
  type OidcTokenExchangeOptions,
} from "./routes/auth";
import { createResourceRoutes } from "./routes/resources";
import { createOpenAiCompatibleEmbeddingProvider } from "./resources/embedding-provider";
import type { EmbeddingProvider } from "./resources/research-save";
import { createRunRegistry, type RunRegistry } from "./ai/run-registry";
import { createRunBus, type RunBus } from "./ai/run-bus";
import { createCallerSession } from "./ai/caller-session";
import { HttpError } from "./http-error";
import { assertMeetingWritable as defaultAssertMeetingWritable, assertWorkspaceWritable as defaultAssertWorkspaceWritable, isWorkspaceReadOnly, type AssertWorkspaceWritable } from "./workspaces/workspace-write-access";
import { createWorkspaceCreator, type WorkspaceCreator } from "./workspaces/create-workspace";
import { createMemberManager, type MemberManager } from "./workspaces/member-manager";
import {
  createWorkspaceSettingsManager,
  type WorkspaceSettingsManager,
} from "./workspaces/workspace-settings-manager";
import { createIdpTokenScopeAdapter, type IdpTokenScopeAdapter } from "./workspaces/idp-scope-adapter";
import { createWorkspaceScopeModule, type WorkspaceScopeModule } from "./workspaces/workspace-scope";
import type { AppBindings } from "./hono-types";
import type { MiddlewareHandler } from "hono";
import { createQuotaRoutes, type QuotaReadPort } from "./routes/quota";
import { getRootConnection, getRootDatabaseSession, removeRootWorkspaceDatabase } from "./db/root-connection";
import { SurrealNativeQuotaClient } from "./db/native-quota/client";
import { QuotaInfoCache } from "./quota/quota-info-cache";
import { SurrealQuotaAuthorityReader } from "./quota/quota-authority-reader";
import {
  QuotaObservationService,
  SurrealQuotaObservationStore,
} from "./quota/quota-observation";
import { QuotaReadService } from "./quota/quota-read-service";
import {
  createOpsQuotaRoutes,
  type QuotaOperatorIntentPort,
} from "./routes/ops-quota";
import { SurrealQuotaLifecycleStore } from "./quota/lifecycle-store";
import { SurrealEntitlementRefreshService } from "./quota/entitlement-refresh";
import { QuotaLifecycleCoordinator } from "./quota/subscription-lifecycle";
import {
  SurrealQuotaIntentStatusReader,
  type QuotaIntentStatusReader,
} from "./quota/quota-intent-status";
import {
  SurrealQuotaNotificationService,
  type QuotaNotificationService,
} from "./quota/quota-notifications";
import { createQuotaNotificationRoutes } from "./routes/quota-notifications";
import {
  SurrealQuotaOpsConsole,
  type QuotaOpsConsolePort,
} from "./quota/quota-ops-console";
import {
  QuotaOpsPreflightService,
  type QuotaOpsFreshReadPort,
  type QuotaOpsPreflightPort,
} from "./quota/quota-ops-preflight";
import { createContentRoutes } from "./routes/content";
import { createLegalContentRoutes } from "./routes/legal-content";
import { PlatformContentService } from "./content/service";
import { SurrealPlatformContentStore } from "./content/store";
import { activeContentCollectionKeys } from "./content/collection-catalog";
import { contentPublisherQuery } from "./content/publisher-session";
import { createContentMcpRoutes } from "./ops/mcp/routes";
import { TestKitService } from "./test-kit/service";
import { normalizeProtectedEmails } from "./test-kit/protected-fixtures";
import { ActivationSummaryService } from "./activation-summary/service";
import { SurrealActivationSummaryStore } from "./activation-summary/store";
import { createActivationSummaryRoutes } from "./routes/activation-summary";
import { createFunnelRoutes } from "./routes/funnel";
import { OpsFollowUpService } from "./ops-follow-up/service";
import { SurrealOpsFollowUpStore } from "./ops-follow-up/store";
import { createOpsFollowUpRoutes } from "./routes/ops-follow-up";
import { OpsProposalService } from "./ops-proposal/service";
import { SurrealOpsProposalStore } from "./ops-proposal/store";
import { createOpsProposalRoutes } from "./routes/ops-proposal";
import { OpsAutonomyService } from "./ops-autonomy/service";
import { SurrealOpsAutonomyStore } from "./ops-autonomy/store";
import { createOpsAutonomyRoutes } from "./routes/ops-autonomy";
import { OpsRunService } from "./ops-run/service";
import { SurrealOpsRunStore } from "./ops-run/store";
import { createOpsRunRoutes } from "./routes/ops-run";
import { createOpsEmployeeRuntimeRoutes } from "./routes/ops-employee-runtime";
import { createOpsPlatformOperatorsRoutes } from "./routes/ops-platform-operators";
import { createOpsTestSubjectsRoutes } from "./routes/ops-test-subjects";
import { createExitIntakeRoutes } from "./routes/exit-intake";
import { createOpsLegalBillingRoutes } from "./routes/ops-legal-billing";
import { createOpsEndpointProbeTemporaryGrantRoutes } from "./routes/ops-endpoint-probe-temporary-grant";
import { createOpsSurrealHealthRoutes } from "./routes/ops-surreal-health";
import type { SurrealHealthExercisePort } from "./ops/surreal-health-exercise";
import { ProductEntitlementService } from "./product-entitlement/service";
import { SurrealProductEntitlementStore } from "./product-entitlement/store";
import { createDiscoverService, type DiscoverService } from "./discover/service";
import { createDiscoverRoutes } from "./routes/discover";
import { createProductEntitlementRoutes } from "./routes/product-entitlement";
import { createContentReaderRoutes, type ContentReaderExchangeHandler } from "./routes/content-reader";
import { createContentReaderExchangeHandler } from "./content/reader-handler";
import { createContentSearchExchangeHandler } from "./content/search-exchange";
import { createEmployeeRoutes } from "./routes/employees";
import { createOfficeRoutes, type OfficeBootstrapAction } from "./routes/office";
import {
  createProductionEmployeeLifecycle,
  getEmployeeRuntime,
  getEmployeeTriggerRuntime,
  resolveWorkspaceBySlug,
} from "../ai/office/employee-service";
import type { EmployeeTriggerRuntime } from "../ai/office/employee-trigger-runtime";
import type { EmployeeRuntime } from "../ai/office/employee-runtime";
import {
  createProductionOfficeBootstrap,
  createProductionOfficeRequestWake,
  createProductionOfficeTaskDispatch,
} from "../ai/office/office-trigger-adapter";
import type { EmployeeLifecycle } from "../ai/office/employee-lifecycle";
import type { EmployeeRuntimeMetrics } from "../ai/office/employee-trigger-runtime";
import type { EmployeeStartupProgress } from "../ai/office/employee-supervisor";
import { AiAllowanceService, type Queryable as AllowanceQueryable } from "./ai-allowance/service";
import { createAiAllowanceOpsStatus } from "./ai-allowance/ops-status";
import { AiAllowancePlanCycleSynchronizer } from "./ai-allowance/plan-cycle";
import { createProjectionVerifier } from "./content/projection-verify";
import { createOpsAiAllowanceRoutes } from "./routes/ops-ai-allowance";
import { createContentResearchSessionFactory, type ContentResearchSessionFactory } from "./research/window";
import { createOpsRolloutRoutes } from "./routes/ops-rollout";
import { RolloutGateService } from "./rollout/service";
import { SurrealRolloutStore } from "./rollout/store";
import { createRolloutGateChecker, type RolloutGateChecker } from "./rollout/gate-check";
import { createOpsInvitationRoutes } from "./routes/ops-invitations";
import { createOpsProvisionTokenRoutes } from "./routes/ops-provision-token";
import { InviteService } from "./invitations/invite-service";
import { SurrealInviteAuditStore } from "./invitations/invite-store";
import {
  createIdpAdminClientSource,
  createIdpDisableUser, createIdpProvisionCancellation,
  createProvisionTokenSource,
  type ProvisionTokenSource,
} from "./invitations/idp-admin-client";
import { createPlatformSecretStore, type PlatformSecretStore } from "./platform/secret-store";

export type AppOptions = {
  assertWorkspaceWritable?: AssertWorkspaceWritable;
  workspaceScope?: WorkspaceScopeModule;
  idpTokenScopeAdapter?: IdpTokenScopeAdapter;
  workspaceCreator?: WorkspaceCreator;
  proTrialService?: ProTrialService;
  workspaceSettingsManager?: WorkspaceSettingsManager;
  memberManager?: MemberManager;
  oidcTokenExchange?: OidcTokenExchangeOptions;
  oidcOpsBrowserProxy?: OidcOpsBrowserProxyOptions;
  renewal?: Parameters<typeof createSessionRoutes>[3];
  requireUser?: () => MiddlewareHandler<AppBindings>;
  /** Mastra router workflow 启动 / 续跑服务。未注入时 /api/chat 返回 501（AI 装配在后续簇接线）。 */
  aiChatService?: AiChatService;
  /** 用调用者 OIDC token authenticate 出 SurrealDB 会话；默认走 createCallerSession。 */
  createCallerSession?: CallerSessionFactory;
  /** run 注册表（owner + streamToken）；默认进程内单例由 createApp 自建。/api/chat 与 /api/chat/stream 共用同一实例。 */
  runRegistry?: RunRegistry;
  /** router workflow 运行过程事件总线（progress/chunk/suspend/done）；默认进程内单例。 */
  runBus?: RunBus;
  /** 资源保存确认动作的 embedding 生成器；默认 env.EMBEDDING_API_KEY 存在时接 openai-compatible。 */
  embeddingProvider?: EmbeddingProvider;
  quotaReadService?: QuotaReadPort;
  quotaOperatorIntents?: QuotaOperatorIntentPort;
  quotaIntentStatus?: QuotaIntentStatusReader;
  quotaNotifications?: QuotaNotificationService;
  quotaOpsConsole?: QuotaOpsConsolePort;
  quotaOpsPreflight?: QuotaOpsPreflightPort;
  /** 平台内容维护服务；生产默认使用独立内容库的 publisher 会话。 */
  platformContentService?: PlatformContentService;
  /** 团队主动共享的启用摘要服务；运营页面与 MCP 复用。 */
  activationSummaryService?: ActivationSummaryService;
  /** 运营机会与内部跟进队列；页面和 MCP 复用。 */
  opsFollowUpService?: OpsFollowUpService;
  opsProposalService?: OpsProposalService;
  opsAutonomyService?: OpsAutonomyService;
  opsRunService?: OpsRunService;
  productEntitlementService?: ProductEntitlementService;
  /** LCA11 公开发现服务；测试可注入替身，默认走 publisher + _system root。 */
  discoverService?: DiscoverService;
  contentReaderExchange?: ContentReaderExchangeHandler;
  /** 虚拟员工生命周期服务（VER02）；默认生产装配。 */
  employeeRuntime?: Pick<EmployeeRuntime, "inspect">;
  /** qa-probe 受控投递口（VER 联验补齐）；默认生产共享单例。 */
  employeeTriggerRuntime?: Pick<EmployeeTriggerRuntime, "enqueue" | "start" | "registerHandler">;
  employeeLifecycle?: EmployeeLifecycle;
  /** slug → db_name 解析（路由层 scope 校验用）；默认 root 读 _system。 */
  employeeWorkspaceResolver?: (slug: string) => Promise<{ dbName: string } | null>;
  /** 虚拟办公室一次性 bootstrap（VO02）；默认生产装配（lifecycle + 通用 trigger runtime）。 */
  officeBootstrap?: OfficeBootstrapAction;
  /** VO03：人类请求终态唤醒；默认生产装配（caller session 校验 + 通用 trigger runtime）。 */
  officeRequestWake?: (input: {
    slug: string;
    callerToken: string;
    notificationId: string;
  }) => Promise<import("../ai/office/office-trigger-adapter").OfficeRequestWakeResult>;
  /** VO06：管理员任务投递（assignee=虚拟员工的 office_task → 通用触发）。 */
  officeTaskDispatch?: (input: {
    slug: string;
    callerToken: string;
    taskId: string;
    requestKey?: string;
  }) => Promise<import("../ai/office/office-trigger-adapter").OfficeTaskDispatchResult>;
  /** LCA05 共享 AI 额度门禁；注入后 /api/chat 新 run 在启动 workflow 前原子预留。 */
  aiAllowance?: AiAllowanceService;
  /** 虚拟员工 runtime 健康/容量快照（VER06）；默认读进程内 runtime 指标。 */
  employeeRuntimeHealth?: () => EmployeeRuntimeMetrics & { startup: EmployeeStartupProgress };
  /** ops 路由鉴权 seam；默认 requirePlatformOperator。 */
  requireOperator?: () => MiddlewareHandler<AppBindings>;
  /** /health 探测连接受控演练服务；默认生产装配（专用探测连接 + 限频/审计）。 */
  surrealHealthExercise?: SurrealHealthExercisePort;
  /** LCA06：调用者 content_reader 研究窗口工厂；默认生产装配（search exchange 复用）。 */
  createContentResearchSession?: ContentResearchSessionFactory;
  /** LCA14/D1：recover/WS 补取的交付复核器工厂；默认生产实现（事实+快照重算，不经 IdP）。 */
  createDeliveryVerifier?: (user: SessionUser) => DeliveryPlatformVerifier;
  /** LCA14：灰度开关控制面服务；注入替身供测试，默认生产 Surreal store。挂载 /api/ops/rollout/*。 */
  rolloutGateService?: RolloutGateService;
  /** LCA14：内容/AI 灰度开关检查器；content-reader、search、legal 检索与 AI chat 共用。默认真实实现（每请求读 _system）。 */
  rolloutGates?: RolloutGateChecker;
  /** G2：运营代办开通服务；默认生产装配（IdP provision token client + workspace creator + 权益/额度）。 */
  inviteService?: InviteService;
  testKitService?: TestKitService;
  /** 会议 SFU 服务；测试注入只读副本以覆盖桥接闸，默认生产装配。 */
  meetingSfu?: PrivateMeetingSfu;
  /** 会议 V2 服务；测试注入内存 store 实例，默认生产 Surreal store。 */
  meetingV2Service?: MeetingV2;
  /** 会议 V2 主持人令牌活性检查；测试注入替身，默认 IdP introspection。 */
  meetingV2CheckActivity?: (token: string) => Promise<boolean>;
  /** G2-rot：平台密封密钥仓；默认由 PLATFORM_SECRET_KEY 装配（缺省即 null，轮换端点 503、token 源回退 env）。 */
  platformSecretStore?: PlatformSecretStore | null;
  /** G2-rot：provision token 懒解析源；默认密封仓优先、IDP_PROVISION_TOKEN 兜底。 */
  provisionTokenSource?: ProvisionTokenSource;
  /** 11.1 债权人令牌入口；默认生产 ClaimsPortalService。 */
  claimsPortalService?: ClaimsPortalService;
};

/** createApp 返回的 Hono 实例上额外挂载的 Bun WS handler；startup 把它透传给 Bun.serve。 */
export type AppWithWebSocket = Hono<AppBindings> & {
  websocket: typeof websocket;
  startTrialJobWorker: ProTrialJobs["startWorker"];
  startInvitationRecovery: () => { stop(): void };
  startMeetingSettlementPatrol: () => ReturnType<RosterMeetingService["startSettlementPatrol"]>;
  /** 系统数据库与 schema 就绪后调用一次：恢复重启前仍在进行的名册会议并续跑封存队列。 */
  startMeetingRecovery: () => ReturnType<RosterMeetingService["startRecovery"]>;
};

/**
 * 生产 AI 自动装配：env 中 AI_PROVIDER / AI_MODEL / AI_API_KEY 三者齐备才接线（生产部署默认走这条）。
 * 任何一项缺失 → 返回 undefined，调用方落到 NOT_WIRED_AI_SERVICE 的 501，部署可观测、不静默。
 */
function buildAutoAiChatService(
  runBus: RunBus,
  platformContentService: PlatformContentService,
  embeddingProvider: EmbeddingProvider | undefined,
  createContentResearchSession: ContentResearchSessionFactory,
  internalAiGate: InternalAiGate,
): AiChatService | undefined {
  if (!env.AI_PROVIDER || !env.AI_MODEL || !env.AI_API_KEY || !env.AI_DELIVERY_KEY) return undefined;
  // TYPESAFE_API_KEY 缺省 → decisionModel 为 undefined，意图分类保持纯 LLM 路径。
  const decisionModel = env.TYPESAFE_API_KEY
    ? createTypeSafeDecisionModel({
        apiKey: env.TYPESAFE_API_KEY,
        model: env.JEV_MODEL,
        timeoutMs: env.JEV_TIMEOUT_MS,
      })
    : undefined;
  const { runner, resumer } = createMastraRunner({
    settings: {
      internalAiGate,
      provider: env.AI_PROVIDER,
      model: env.AI_MODEL,
      apiKey: env.AI_API_KEY,
      baseUrl: env.AI_BASE_URL,
    },
    decisionModel: decisionModel ? meteredDecision(decisionModel, internalAiGate, env.JEV_MODEL) : undefined,
    jevConfidenceThreshold: env.JEV_CONFIDENCE_THRESHOLD,
    // 资源检索查询向量与保存路径共用同一服务端 embedding key（RR-014）
    embeddingProvider,
    // LCA06：授权内容研究窗口（content_reader 会话服务端自持；复用 LCA04 search exchange）
    // LCA14：与 HTTP 路径共用同一开关接线（search exchange 内嵌 legal_content_access 检查）。
    createContentResearchSession,
  });
  return createAiChatService({ runBus, runner, resumer });
}

function createDefaultQuotaReadService(): QuotaReadService {
  return new QuotaReadService(
    new SurrealQuotaAuthorityReader(),
    new SurrealNativeQuotaClient({
      async query<T>(sql: string, params?: Record<string, unknown>): Promise<T> {
        return await getRootConnection().query(sql, params) as T;
      },
    }),
    new QuotaInfoCache(),
    new QuotaObservationService(new SurrealQuotaObservationStore()),
  );
}

function createDefaultPlatformContentService(): PlatformContentService {
  const store = new SurrealPlatformContentStore(contentPublisherQuery);
  return new PlatformContentService({
    store,
    // 来源由运营端登记到平台内容库；动态读取避免发布进程重启后回退到旧配置。
    sourceProvider: { list: () => store.listSources?.() ?? Promise.resolve([]) },
    activeCollectionKeys: activeContentCollectionKeys,
  });
}

const defaultQuotaOperatorIntents: QuotaOperatorIntentPort = {
  submitOperatorIntent(input) {
    const db = getRootConnection();
    return new QuotaLifecycleCoordinator(
      new SurrealQuotaLifecycleStore(db),
      new SurrealEntitlementRefreshService(db),
      `quota:http:${process.pid}`,
    ).submitOperatorIntent(input);
  },
};

/** 默认 AI 服务：AI 装配未接线时让 /api/chat 明确返回 501，而不是 404 / 静默 500。 */
const NOT_WIRED_AI_SERVICE: AiChatService = {
  async startChat() {
    throw new HttpError(501, "ai-not-configured", "AI chat service is not wired up in this deployment");
  },
  async resumeChat() {
    throw new HttpError(501, "ai-not-configured", "AI chat service is not wired up in this deployment");
  },
};

/**
 * 装配所有路由，返回链式 .route() 推导出的 Hono（**保留** 每条子路由 schema）。
 * 一旦改回逐条 in-place `app.route(...)` 调用或给返回值标 `: Hono<AppBindings>`，
 * schema 会被丢弃、hc<AppType> 的 path 退化为 unknown。AppType 从这里推导。
 */
function buildRoutes(options: AppOptions, aiStream: ReturnType<typeof createAiStreamRoutes>, trialJobs: ProTrialJobs) {
  const assertWorkspaceWritable = options.assertWorkspaceWritable ?? defaultAssertWorkspaceWritable;
  const assertMeetingWritable = options.assertWorkspaceWritable ?? defaultAssertMeetingWritable;
  const workspaceScope = options.workspaceScope ?? createWorkspaceScopeModule();
  const idpTokenScopeAdapter = options.idpTokenScopeAdapter ?? createIdpTokenScopeAdapter();
  const workspaceCreator = options.workspaceCreator ?? createWorkspaceCreator({ idpTokenScopeAdapter, deliverTrial: deliverProTrial });
  const workspaceSettingsManager = options.workspaceSettingsManager ?? createWorkspaceSettingsManager();
  const runRegistry = options.runRegistry ?? createRunRegistry();
  const runBus = options.runBus ?? createRunBus();
  const embeddingProvider =
    options.embeddingProvider ??
    (env.EMBEDDING_API_KEY
      ? createOpenAiCompatibleEmbeddingProvider({ apiKey: env.EMBEDDING_API_KEY })
      : undefined);
  const platformContentService = options.platformContentService ?? createDefaultPlatformContentService();
  const opsAutonomyService = options.opsAutonomyService
    ?? new OpsAutonomyService(new SurrealOpsAutonomyStore());
  const activationSummaryService = options.activationSummaryService
    ?? new ActivationSummaryService(new SurrealActivationSummaryStore(), opsAutonomyService);
  const opsFollowUpService = options.opsFollowUpService
    ?? new OpsFollowUpService(new SurrealOpsFollowUpStore(), undefined, opsAutonomyService);
  const opsProposalService = options.opsProposalService
    ?? new OpsProposalService(new SurrealOpsProposalStore(), opsFollowUpService, opsAutonomyService);
  const opsRunService = options.opsRunService ?? new OpsRunService(new SurrealOpsRunStore(), opsAutonomyService);
  // LCA14：全链路共用同一开关检查器（每请求读 _system，无缓存）；默认生产实现。
  const rolloutGates = options.rolloutGates ?? createRolloutGateChecker();
  const contentSearchExchange = createContentSearchExchangeHandler({ rolloutGates });
  const contentResearchSession = options.createContentResearchSession
    ?? createContentResearchSessionFactory({ searchExchange: contentSearchExchange });
  const rolloutGateService = options.rolloutGateService
    ?? new RolloutGateService(new SurrealRolloutStore());
  const internalAiRegistration = new InternalAiRegistration(async () => getRootDatabaseSession("_system"), new CompanyStatusClient(env.INTERNAL_AI_COMPANY_STATUS_URL));
  const internalAiGate = new InternalAiGate(new InternalAiStore(async () => getRootDatabaseSession("_system")), activity => internalAiRegistration.assertCurrent(activity));
  const autoAiChatService = options.aiChatService
    ?? buildAutoAiChatService(runBus, platformContentService, embeddingProvider, contentResearchSession, internalAiGate);
  const aiAllowanceService = options.aiAllowance ?? new AiAllowanceService({
    workspaceSession: async (db) => (await getRootDatabaseSession(db)) as unknown as AllowanceQueryable,
    systemSession: async () => (await getRootDatabaseSession("_system")) as unknown as AllowanceQueryable,
  });
  // LCA13：运营解释视图注入真实账本事实、投影核验与幂等 plan-cycle 同步。
  const aiAllowancePlanCycle = new AiAllowancePlanCycleSynchronizer({
    workspaceSession: async (db) => (await getRootDatabaseSession(db)) as unknown as AllowanceQueryable,
  });
  const productEntitlementService = options.productEntitlementService
    ?? new ProductEntitlementService(
      new SurrealProductEntitlementStore(),
      undefined,
      {
        aiStatus: createAiAllowanceOpsStatus(aiAllowanceService),
        projectionVerify: createProjectionVerifier(),
        syncPlanCycle: async (directive, correlationId) => {
          await aiAllowancePlanCycle.sync(directive, correlationId);
        },
      },
    );
  const platformSecretStore = options.platformSecretStore !== undefined
    ? options.platformSecretStore
    : createPlatformSecretStore(env.PLATFORM_SECRET_KEY);
  const provisionTokenSource = options.provisionTokenSource ?? createProvisionTokenSource({
    secretStore: platformSecretStore,
    envToken: env.IDP_PROVISION_TOKEN,
  });
  const idpBaseUrl = (env.IDP_ADMIN_BASE_URL ?? new URL(env.OIDC_ISSUER).origin).replace(/\/+$/, "");
  const idpTenantSlug = env.IDP_ADMIN_TENANT
    ?? env.OIDC_ISSUER.replace(/\/+$/, "").split("/").pop()
    ?? "ck";
  const idpAdminSource = createIdpAdminClientSource({
    tokenSource: provisionTokenSource,
    baseUrl: idpBaseUrl,
    tenantSlug: idpTenantSlug,
  });
  const memberManager = options.memberManager ?? createMemberManager({
    idpAdminSource, onAccessReduced: runRegistry.disconnectMember,
  });
  const inviteService = options.inviteService ?? new InviteService({
    idp: idpAdminSource,
    workspaceCreator,
    products: productEntitlementService,
    allowance: aiAllowanceService,
    store: new SurrealInviteAuditStore(),
    defaultProductRevision: async () => {
      const db = await getRootDatabaseSession("_system");
      const row = (await db.query(
        "SELECT VALUE revision.product_revision FROM ONLY pro_trial_configuration:current;",
      )) as unknown;
      const value = (Array.isArray(row) ? row : [row]).find((v) => v != null);
      return value == null ? null : String(value);
    },
  });
  const discoverService = options.discoverService ?? createDiscoverService({
    content: contentPublisherQuery,
    system: {
      async query(sql, params) {
        return (await getRootDatabaseSession("_system", env.SURREAL_NS)).query(sql, params);
      },
    },
    entitlementStore: new SurrealProductEntitlementStore(),
  });
  const quotaReadService =
    options.quotaReadService ?? createDefaultQuotaReadService();
  const quotaOpsConsole =
    options.quotaOpsConsole ?? new SurrealQuotaOpsConsole();
  const quotaOpsPreflight =
    options.quotaOpsPreflight
    ?? new QuotaOpsPreflightService(
      quotaReadService as unknown as QuotaOpsFreshReadPort,
      quotaOpsConsole,
    );

  const base = new Hono<AppBindings>();
  const publicAnnouncements = createPublicAnnouncementReader();
  const resolvePortalWorkspace = options.employeeWorkspaceResolver ?? resolveWorkspaceBySlug;
  const meetingEvidence = configuredMeetingEvidence();
  const recording = configuredTrackRecording();
  let roster: RosterMeetingService;
  const evidenceJobs = meetingEvidence && recording && meetingEvidence.finalization(
    guardEvidenceWorkspace(workspaceDatabaseExists, (job) => job.kind === "daily"
      ? finalizeDaily(meetingEvidence, recording, job) : roster.finalizeEvidence(job)),
    evidenceAbandonReason(workspaceDatabaseExists),
  );
  const meetingSfu = options.meetingSfu ?? createPrivateMeetingSfu(env, recording?.start.bind(recording),
    meetingEvidence && recording && evidenceJobs ? dailyRecording(meetingEvidence, recording, evidenceJobs) : undefined, recording?.ready.bind(recording));
  roster = new RosterMeetingService({ media: meetingSfu, evidence: meetingEvidence, recording, evidenceJobs,
    assertWorkspaceWritable: assertMeetingWritable,
    settlement: meetingEvidence && recording && evidenceJobs ? new RosterSettlementStore() : undefined,
    requireEvidence: env.NODE_ENV === "production" });
  if (env.DEPLOYMENT_MODE === "self-host") {
    for (const path of ["/api/ops/*", "/api/billing/*", "/api/pro-trial/*", "/api/workspaces/:slug/pro-trial", "/api/internal-ai/*", TRIAL_PATH]) {
      base.use(path, async c => c.notFound());
    }
  }
  base.use("*", requestLogger);
  base.use("*", securityHeaders);
  base.use("*", edgeObservabilityHeaders);
  base.use(TRIAL_PATH, trialRequestCors());
  base.use("*", publicProtection.traffic);
  base.onError(handleError);

  const routes = base
    .route("/", healthRoutes)
    .route("/", createPaddleWebhookRoutes())
    .route("/", createPaddleCheckoutRoutes(undefined, options.requireUser))
    .route("/", createPaddleReconciliationOpsRoutes())
    .route("/", createDeliveryOrderRoutes({ requireUser: options.requireUser }))
    .route("/", createUpgradeProbeRoutes(workspaceScope))
    .route("/", createTrialRequestRoutes())
    .route("/", createCspReportRoutes())
    .route("/", createAuthRoutes(
      options.oidcTokenExchange ?? createOidcTokenExchangeFromEnv(),
      options.oidcOpsBrowserProxy ?? createOidcOpsBrowserProxyFromEnv(),
    ))
    .route("/", createInternalIdpRoutes(workspaceScope))
    .route("/", createSessionRoutes(workspaceScope, idpTokenScopeAdapter, options.requireUser, options.renewal))
    .route("/", createWorkspaceSelectionReceiptRoutes({ requireUser: options.requireUser }))
    .route("/", createMeetingIceRoutes({ workspaceScope, requireUser: options.requireUser }))
    .route("/", createMeetingSfuRoutes({
      assertWorkspaceWritable: assertMeetingWritable,
      existingRosterCredential: (actor, room) => roster.existingHostCredential(actor, room),
      workspaceScope, requireUser: options.requireUser, service: meetingSfu,
      transcriptionQuota: createHostedTranscriptionQuotaFactory({
        metrics: env.NODE_ENV === "production" ? createTranscriptionQuotaMetrics() : undefined,
      }),
    }))
    .route("/", createMeetingRosterRoutes({
      assertWorkspaceWritable: assertMeetingWritable,
      requireUser: options.requireUser, evidence: meetingEvidence,
      service: roster, workspaceScope,
    }))
    .route("/", createMeetingV2Routes({ workspaceScope, requireUser: options.requireUser, sfu: meetingSfu, service: options.meetingV2Service, checkActivity: options.meetingV2CheckActivity }))
    .route("/", createMeetingNotesRoutes({ workspaceScope, requireUser: options.requireUser, assertWorkspaceWritable }))
    .route("/", createInternalAiIdentityRoutes({ db: async () => getRootDatabaseSession("_system"), requireUser: options.requireUser?.() }))
    .route("/", createContentReaderRoutes({
      exchange: options.contentReaderExchange ?? createContentReaderExchangeHandler({ rolloutGates }),
      searchExchange: contentSearchExchange,
      requireUser: options.requireUser,
    }))
    .route("/", createProTrialRoutes(options.proTrialService ?? new ProTrialService(new SurrealTrialStore(), workspaceCreator),
      options.requireUser, undefined, undefined, undefined, trialJobs))
    .route("/", createWorkspaceRoutes(workspaceCreator, workspaceScope, options.requireUser, workspaceSettingsManager))
    .route("/", createWorkspaceBillingRoutes({ requireUser: options.requireUser }))
    .route("/", createHostedTranscriptionUsageRoutes({ requireUser: options.requireUser }))
    .route("/", createMemberRoutes(memberManager, options.requireUser))
    .route("/", createCreditorAnnouncementRoutes({
      assertWorkspaceWritable,
      workspaceScope,
      resolveWorkspace: resolvePortalWorkspace,
      publicReader: publicAnnouncements,
      requireUser: options.requireUser,
    }))
    .route("/", createClaimsPortalRoutes({
      assertWorkspaceWritable,
      workspaceScope,
      service: options.claimsPortalService ?? new ClaimsPortalService({
        resolveWorkspace: resolvePortalWorkspace,
        isWorkspaceReadOnly,
      }),
      getAnnouncementSummary: publicAnnouncements.summary,
      requireUser: options.requireUser,
    }))
    .route("/", createObserverPortalRoutes({
      assertWorkspaceWritable,
      access: new ObserverAccess({ resolveWorkspace: resolvePortalWorkspace, isWorkspaceReadOnly }),
      workspaceScope,
      requireUser: options.requireUser,
    }))
    .route("/", createEmployeeRoutes({
      assertWorkspaceWritable,
      lifecycle: options.employeeLifecycle ?? createProductionEmployeeLifecycle(),
      runtime: options.employeeRuntime ?? getEmployeeRuntime(),
      triggerRuntime: options.employeeTriggerRuntime ?? getEmployeeTriggerRuntime(),
      resolveWorkspace: options.employeeWorkspaceResolver ?? resolveWorkspaceBySlug,
      requireUser: options.requireUser,
    }))
    .route("/", createOfficeRoutes({
      assertWorkspaceWritable,
      openCallerSession: options.createCallerSession,
      bootstrap: options.officeBootstrap ?? createProductionOfficeBootstrap(),
      wakeRequest: options.officeRequestWake ?? createProductionOfficeRequestWake(),
      dispatchTask: options.officeTaskDispatch ?? createProductionOfficeTaskDispatch(),
      resolveWorkspace: options.employeeWorkspaceResolver ?? resolveWorkspaceBySlug,
      requireUser: options.requireUser,
    }))
    .route(
      "/",
      createQuotaRoutes(
        quotaReadService,
        options.requireUser,
      ),
    )
    .route(
      "/",
      createOpsQuotaRoutes({
        reads: quotaReadService,
        console: quotaOpsConsole,
        preflight: quotaOpsPreflight,
        intents: options.quotaOperatorIntents ?? defaultQuotaOperatorIntents,
        intentStatus:
          options.quotaIntentStatus ?? new SurrealQuotaIntentStatusReader(),
        requireUser: options.requireUser,
      }),
    )
    .route(
      "/",
      createQuotaNotificationRoutes(
        options.quotaNotifications ?? new SurrealQuotaNotificationService(),
        options.requireUser,
      ),
    )
    .route("/", createContentRoutes({ service: platformContentService, requireUser: options.requireUser }))
    .route("/", createDiscoverRoutes({ service: discoverService, requireUser: options.requireUser }))
    .route("/", createLegalContentRoutes({
      requireUser: options.requireUser,
      openContentSession: contentResearchSession,
      embeddingProvider,
    }))
    .route("/", createActivationSummaryRoutes({
      service: activationSummaryService,
      requireUser: options.requireUser,
    }))
    .route("/", createFunnelRoutes())
    .route("/", createCspReportOpsRoutes())
    .route("/", createOpsFollowUpRoutes({ service: opsFollowUpService }))
    .route("/", createOpsProposalRoutes({ service: opsProposalService }))
    .route("/", createOpsAutonomyRoutes({ service: opsAutonomyService }))
    .route("/", createOpsRunRoutes({ service: opsRunService }))
    .route("/", createOpsPlatformOperatorsRoutes())
    .route("/", createOpsTestSubjectsRoutes({ workspaceCreator }))
    .route("/", createExitIntakeRoutes())
    .route("/", createOpsLegalBillingRoutes())
    .route("/", createOpsEndpointProbeTemporaryGrantRoutes())
    .route("/", createOpsEmployeeRuntimeRoutes({
      health: options.employeeRuntimeHealth,
      requireOperator: options.requireOperator,
    }))
    .route("/", createOpsSurrealHealthRoutes({
      service: options.surrealHealthExercise,
      requireOperator: options.requireOperator,
    }))
    .route("/", createProductEntitlementRoutes({ service: productEntitlementService, requireCustomer: options.requireUser }))
    .route("/", createContentMcpRoutes({
      service: platformContentService,
      activationSummaryService,
      opsFollowUpService,
      opsProposalService,
      opsAutonomyService,
      opsRunService,
      testKitService: options.testKitService ?? new TestKitService({
        invites: inviteService,
        members: memberManager,
        getSystemDb: () => getRootDatabaseSession("_system"),
        idpFindUser: async (email) => {
          const idp = await idpAdminSource();
          if (!idp) throw new Error("idp admin not configured");
          const user = await idp.findUserByEmail(email);
          return user ? { id: user.id, status: user.status } : null;
        },
        reaperDeps: async () => ({
          systemDb: {
            async query(sql, params) {
              return (await getRootDatabaseSession("_system")).query(sql, params);
            },
          },
          dropDatabase: removeRootWorkspaceDatabase,
          cancelIdpProvision: createIdpProvisionCancellation(idpAdminSource),
          disableIdpUser: createIdpDisableUser(idpAdminSource),
          findIdpUserByEmail: async (email: string) => {
            const idp = await idpAdminSource();
            if (!idp) throw new Error("idp admin not configured");
            return await idp.findUserByEmail(email);
          },
          workspaceDb: async (dbName) => await getRootDatabaseSession(dbName),
          protectedEmails: env.TEST_KIT_PROTECTED_EMAILS,
          now: () => new Date(),
        }),
        emailPattern: env.TEST_KIT_EMAIL_PATTERN,
        maxActive: env.TEST_KIT_MAX_ACTIVE,
        expirySweepRequested: env.TEST_KIT_EXPIRY_MODE === "approved",
        protectedEmails: env.TEST_KIT_PROTECTED_EMAILS,
        quotaPlanRevisionId: env.TEST_SUBJECT_QUOTA_PLAN_REVISION,
      }),
    }))
    .route(
      "/",
      createAiChatRoutes({
        assertWorkspaceWritable,
        internalAiGate: options.aiChatService ? undefined : internalAiGate,
        deliveries: env.AI_DELIVERY_KEY ? new ChatDeliveryStore(env.AI_DELIVERY_KEY) : undefined,
        service: autoAiChatService ?? NOT_WIRED_AI_SERVICE,
        createCallerSession: options.createCallerSession ?? ((rawToken) => createCallerSession(rawToken)),
        registry: runRegistry,
        allowance: aiAllowanceService,
        createContentResearchSession: contentResearchSession,
        createDeliveryVerifier: options.createDeliveryVerifier ?? createDeliveryVerifierFactory({ rolloutGates }),
        rolloutGates,
        requireUser: options.requireUser,
      }),
    )
    .route("/", createOpsInternalAiRoutes({ gate: internalAiGate, registration: internalAiRegistration, runtime: { provider: env.AI_PROVIDER, model: env.AI_MODEL, endpoint: env.AI_BASE_URL, jevModel: env.JEV_MODEL, jevEnabled: Boolean(env.TYPESAFE_API_KEY) } }))
    .route("/", createOpsAiAllowanceRoutes({ service: aiAllowanceService }))
    .route("/", createOpsRolloutRoutes({ service: rolloutGateService }))
    .route("/", createOpsInvitationRoutes({ service: inviteService, requireOperator: options.requireOperator }))
    .route("/", createOpsProvisionTokenRoutes({
      tokenSource: provisionTokenSource,
      secretStore: platformSecretStore,
      envTokenConfigured: Boolean(env.IDP_PROVISION_TOKEN),
      baseUrl: idpBaseUrl,
      tenantSlug: idpTenantSlug,
      requireOperator: options.requireOperator,
    }))
    .route("/", aiStream)
    .route(
      "/",
      createResourceRoutes({
        assertWorkspaceWritable,
        createCallerSession: options.createCallerSession ?? ((rawToken) => createCallerSession(rawToken)),
        embeddingProvider,
        requireUser: options.requireUser,
      }),
    );
  return {
    routes,
    startMeetingSettlementPatrol: () => roster.startSettlementPatrol(),
    startMeetingRecovery: () => roster.startRecovery(),
    startInvitationRecovery: () => inviteService.startInvitationRecovery([...normalizeProtectedEmails(env.TEST_KIT_PROTECTED_EMAILS)]),
  };
}

/** 端到端类型来源：route schema 完整的 Hono，供 web 端 hc<AppType> 推导。 */
export type AppType = ReturnType<typeof buildRoutes>["routes"];

export function createApp(options: AppOptions = {}): AppWithWebSocket {
  // /api/chat（注册 run）与 /api/chat/stream（按 streamToken 订阅）必须共用同一注册表与总线。
  const runRegistry = options.runRegistry ?? createRunRegistry();
  const runBus = options.runBus ?? createRunBus();
  const aiStream = createAiStreamRoutes({ registry: runRegistry, bus: runBus });
  const idpTokenScopeAdapter = options.idpTokenScopeAdapter ?? createIdpTokenScopeAdapter();
  const workspaceCreator = options.workspaceCreator ?? createWorkspaceCreator({ idpTokenScopeAdapter, deliverTrial: deliverProTrial });
  const trialJobs = new ProTrialJobs(new SurrealTrialJobStore(), new SurrealTrialStore(), workspaceCreator);
  const { routes, startInvitationRecovery, startMeetingSettlementPatrol, startMeetingRecovery } = buildRoutes({ ...options, runRegistry, runBus, idpTokenScopeAdapter, workspaceCreator }, aiStream, trialJobs);

  // 把 Bun WS handler 挂到 app 上，startup 透传给 Bun.serve；不改变 app 的 fetch/request 用法。
  return Object.assign(routes, { websocket, startTrialJobWorker: () => trialJobs.startWorker(), startInvitationRecovery, startMeetingSettlementPatrol, startMeetingRecovery }) as unknown as AppWithWebSocket;
}
