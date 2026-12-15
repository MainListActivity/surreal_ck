import { createTrialRequestRoutes, trialRequestCors } from "./routes/trial-request";
import { createCspReportOpsRoutes, createCspReportRoutes } from "./routes/csp-report";
import { createPaddleCheckoutRoutes } from "./routes/paddle-checkout";
import { createPaddleWebhookRoutes } from "./routes/paddle-webhook";
import { createDeliveryOrderRoutes } from "./routes/delivery-orders";
import { createUpgradeProbeRoutes } from "./self-host/upgrade-probe";
import { evidenceAbandonReason } from "./meeting/evidence-abandon";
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
import { createMeetingIceRoutes } from "./routes/meeting-ice";
import { createMeetingSfuRoutes, createPrivateMeetingSfu } from "./routes/meeting-sfu";
import { dailyRecording, finalizeDaily } from "./meeting/evidence-daily";
import { createMeetingRosterRoutes } from "./routes/meeting-roster";
import { configuredMeetingEvidence } from "./meeting/evidence-archive";
import { configuredTrackRecording } from "./meeting/evidence-recording";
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
import { assertWorkspaceWritable as defaultAssertWorkspaceWritable, isWorkspaceReadOnly, type AssertWorkspaceWritable } from "./workspaces/workspace-write-access";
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
  /** 平台内容维护服务；生产默认使…10974 tokens truncated…ansaction" as const } : {}),
    customerId: row.customer_id ?? null, planCode: row.hosted_price_code ?? null,
    seatQuantity: row.seat_quantity ?? null, status: row.status, quotaState: row.quota_state,
    ...(row.auto_review_reason ? { reviewReason: row.auto_review_reason } : {}),
  }));
}

export async function findPaddleClaimTargets(db: OpsControlDb, kind: "workspace" | "billing_account", query: string): Promise<OpsTarget[]> {
  const key = kind === "workspace" ? "slug" : "account_key";
  const [rows] = await db.query<[{ id: RecordId; name: string; key: string }[]]>(`
    SELECT id, name, ${key} AS key FROM ${kind} WHERE status = "active"
      AND ((<string> id) = $query OR string::lowercase(${key}) CONTAINS $needle OR string::lowercase(name) CONTAINS $needle)
    ORDER BY key LIMIT $limit TIMEOUT 15s;
  `, { query, needle: query.toLowerCase(), limit: pageSize }).collect();
  return rows.map((row) => ({ ...row, id: String(row.id) }));
}
