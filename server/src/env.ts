import { z } from "zod";
import { TRIAL_V4_REVISION_KEY } from "@surreal-ck/shared/native-quota";
import { cloudAuthorizationConfig } from "@surreal-ck/shared/delivery-cloud-authorization";
import { DEFAULT_OIDC_UPSTREAM_TIMEOUT_MS } from "./oidc/upstream-fetch";

export const DEFAULT_TEST_SUBJECT_QUOTA_PLAN_REVISION = `quota_plan_revision:${TRIAL_V4_REVISION_KEY}`;

function iceUrls(pattern: RegExp, message: string) {
  return z.string().default("")
    .transform((value) => value.split(",").map((url) => url.trim()).filter(Boolean))
    .pipe(z.array(z.string().regex(pattern, message)));
}

function emptyEnvValue(value: unknown) {
  return typeof value === "string" && value.trim() === "" ? undefined : value;
}

const EnvSchema = z.object({
  DEPLOYMENT_MODE: z.enum(["saas", "self-host"]).default("saas"),
  EXPIRED_WORKSPACE_VIEWER: z.preprocess(emptyEnvValue, z.enum(["on", "off"]).default("off")),
  EXPIRED_WORKSPACE_VIEWER_SLUGS: z.preprocess(emptyEnvValue, z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}(?:,[a-zA-Z0-9][a-zA-Z0-9_-]{0,79})*$/u).optional()),
  SELF_HOST_LICENSE_ID: z.string().optional(),
  SELF_HOST_CONFIG_DIR: z.string().startsWith("/").optional(),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  HOST: z.string().min(1).default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().max(65535).default(8080),
  // 发布桥接进程以 off 启动：只服务 HTTP，不跑后台循环，避免与正式进程并发执行（见 production-release runbook）。
  SERVER_BACKGROUND_WORKERS: z.enum(["on", "off"]).default("on"),
  // 关停排空上限：先停监听并等待在途请求，超时强制断开（origin 指纹跳过后该值只在完整激活的重启中生效）。
  SERVER_SHUTDOWN_DRAIN_MS: z.coerce.number().int().positive().default(10000),
  // 备份窗口维护写围栏标记文件（root 所有；存在即激活写围栏，hono 不停机）。
  SURREAL_MAINTENANCE_FENCE_FILE: z.string().default("/etc/surreal-ck/maintenance-fence.active"),
  /** 启动内存 profiling：仅基准/排障显式开启；默认完全关闭。 */
  STARTUP_MEMORY_PROFILE: z.enum(["0", "1"]).default("0"),
  STARTUP_MEMORY_PROFILE_INTERVAL_MS: z.coerce.number().int().positive().max(60_000).default(250),

  EDGE_PROXY_SECRET: z.string().optional(),
  TURNSTILE_SECRET: z.string().optional(),
  TURNSTILE_HOSTNAMES: z.string().optional(),
  // 仅私有申报门户使用；实际密钥从后端容器的固定只读挂载读取。
  SELF_HOST_CLAIMS_TURNSTILE: z.string().optional(),
  SELF_HOST_CLAIMS_TURNSTILE_HOSTNAME: z.string().optional(),
  TRIAL_REQUEST_ORIGIN: z.string().url().optional(),
  TRIAL_FEEDBACK_URL: z.string().url().optional(),
  LEGAL_RETENTION_MODE: z.enum(["dry-run", "enforce"]).default("dry-run"),

  PADDLE_ENVIRONMENT: z.preprocess(emptyEnvValue, z.enum(["sandbox", "production"]).optional()),
  PADDLE_SANDBOX_CHANGE_QA_SCOPE: z.preprocess(emptyEnvValue, z.union([
    z.literal("off"),
    z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}:qa-[a-z0-9][a-z0-9-]{0,59}$/u),
  ]).default("off")),
  PADDLE_API_KEY: z.preprocess(emptyEnvValue, z.string().optional()),
  PADDLE_WEBHOOK_SECRET: z.preprocess(emptyEnvValue, z.string().optional()),
  // Explicit environment-specific SaaS webhook URL; absent means notification reconciliation stays read-only.
  PADDLE_FIRST_PAYMENT_RECOVERY_WEBHOOK_URL: z.preprocess(emptyEnvValue, z.string().optional()),
  PADDLE_FIRST_PAYMENT_RECOVERY_NOTIFICATION_SETTING_ID: z.preprocess(emptyEnvValue, z.string().optional()),
  PADDLE_LIVE_AUTO_PROVISION: z.preprocess((value) => value === "" ? undefined : value, z.enum(["on", "off"]).default("off")),
  // Cutover guard: fixed transactions cannot be issued while pre-migration backends still receive traffic.
  PADDLE_WORKSPACE_FIXED_CHECKOUT: z.preprocess(emptyEnvValue, z.enum(["on", "off"]).default("off")),
  // 交付服务调用内部订单控制面的 Bearer 令牌只以 SHA-256 摘要配置；吊销即更换摘要。
  DELIVERY_CONTROL_TOKEN_SHA256: z.preprocess(emptyEnvValue, z.string().regex(/^[a-f\d]{64}$/u).optional()),
  // 交付服务凭证上传入口（浏览器直传 age 密文，主应用不经手）。
  DELIVERY_UPLOAD_URL: z.preprocess(emptyEnvValue, z.string().url().optional()),
  // 只允许公开的云身份标识与 CloudFormation 模板地址。
  DELIVERY_CLOUD_AUTHORIZATION: z.preprocess((value) => {
    if (typeof value !== "string" || !value.trim()) return undefined;
    try { return JSON.parse(value) as unknown; } catch { return null; }
  }, cloudAuthorizationConfig.optional()),

  // 运营告警默认出口：公司系统（company/main 的 ops_alert）。URL 与写入密钥须一起配置；空串等价未配置，未配置时只保留现有日志。
  OPS_ALERT_COMPANY_URL: z.preprocess(emptyEnvValue, z.url({ protocol: /^https?$/u }).optional()),
  OPS_ALERT_COMPANY_NS: z.preprocess(emptyEnvValue, z.string().regex(/^\w+$/u).default("company")),
  OPS_ALERT_COMPANY_DB: z.preprocess(emptyEnvValue, z.string().regex(/^\w+$/u).default("main")),
  OPS_ALERT_COMPANY_ACCESS: z.preprocess(emptyEnvValue, z.string().regex(/^\w+$/u).default("ops_alert_writer")),
  OPS_ALERT_COMPANY_KEY: z.preprocess(emptyEnvValue, z.string().min(16).optional()),
  // 可选第二出口：通用 webhook（POST JSON），可选 HMAC 签名密钥。
  OPS_ALERT_WEBHOOK_URL: z.preprocess(emptyEnvValue, z.url({ protocol: /^https?$/u }).optional()),
  OPS_ALERT_WEBHOOK_SECRET: z.preprocess(emptyEnvValue, z.string().min(16).optional()),
  /** 同一告警 key 的外发限流窗口（分钟）。 */
  OPS_ALERT_DEDUPE_MINUTES: z.preprocess(emptyEnvValue, z.coerce.number().int().min(1).max(1440).default(30)),

  TURN_SHARED_SECRET: z.preprocess(
    (value) => typeof value === "string" && value.trim() === "" ? undefined : value,
    z.string().min(1).optional(),
  ),
  TURN_URLS: iceUrls(/^turns?:(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:.]+\])(?::\d+)?(?:\?transport=(?:udp|tcp))?$/u, "Expected a TURN URL"),
  STUN_URLS: iceUrls(/^stun:(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:.]+\])(?::\d+)?$/u, "Expected a STUN URL"),
  TURN_CREDENTIAL_TTL_SECONDS: z.coerce.number().int().min(1).max(900).default(600),
  MEETING_GUEST_ORIGIN: z.preprocess(value => value === "" ? undefined : value, z.string().url().optional()),
  MEETING_GUEST_TRUST_PROXY: z.enum(["0", "1"]).default("0"),
  MEETING_SFU_PRIVATE_URL: z.preprocess((v) => v === "" ? undefined : v, z.url().optional()),
  MEETING_SFU_SIGNAL_URL: z.preprocess((v) => v === "" ? undefined : v, z.url().optional()),
  MEETING_SFU_APP_ORIGIN: z.preprocess((v) => v === "" ? undefined : v, z.url().optional()),
  MEETING_SFU_KEY: z.preprocess((v) => v === "" ? undefined : v, z.string().min(8).optional()),
  MEETING_SFU_SECRET: z.preprocess((v) => v === "" ? undefined : v, z.string().min(32).optional()),
  MEETING_SFU_MAX_SEATS: z.coerce.number().int().min(1).max(30).default(30),
  // 会议实时转写：服务端直连 OpenAI Realtime 转写与 Google Vertex AI Live API，按 PROVIDERS 顺序故障转移；
  // 只有配了凭据的提供方生效，都没配则不开放转写入口。空串等价未配置。
  MEETING_TRANSCRIBE_PROVIDERS: z.preprocess((v) => v === "" ? undefined : v, z.string().regex(/^(?:openai|google)(?:,(?:openai|google))*$/u).default("google,openai")),
  MEETING_TRANSCRIBE_LANGUAGE: z.preprocess((v) => v === "" ? undefined : v, z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z]{2,4})?$/u).default("zh-CN")),
  MEETING_OPENAI_API_KEY: z.preprocess((v) => v === "" ? undefined : v, z.string().min(1).optional()),
  MEETING_OPENAI_TRANSCRIBE_MODEL: z.preprocess((v) => v === "" ? undefined : v, z.string().min(1).default("gpt-live-transcribe")),
  /** 服务账号 JSON 的 base64（也接受单行 JSON；需 Vertex AI User 角色）；project_id 取自其中。 */
  MEETING_GOOGLE_SA_JSON: z.preprocess((v) => v === "" ? undefined : v, z.string().min(1).optional()),
  MEETING_GOOGLE_LOCATION: z.preprocess((v) => v === "" ? undefined : v, z.string().regex(/^[a-z0-9-]+$/u).default("global")),
  MEETING_GOOGLE_TRANSCRIBE_MODEL: z.preprocess((v) => v === "" ? undefined : v, z.string().min(1).default("gemini-3.5-transcribe-live")),
  /** 生成会议纪要的 Vertex Gemini 模型，凭据同 MEETING_GOOGLE_SA_JSON。 */
  MEETING_MINUTES_MODEL: z.preprocess((v) => v === "" ? undefined : v, z.string().regex(/^[a-z0-9.-]+$/u).default("gemini-3.5-flash")),
  MEETING_ROSTER_PEPPER: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.string().min(32).optional(),
  ),
  MEETING_ROSTER_ORIGIN: z.preprocess((value) => value === "" ? undefined : value, z.url().optional()),
  MEETING_EVIDENCE_DIR: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("/").optional()),
  MEETING_EVIDENCE_MASTER_KEY: z.preprocess((value) => value === "" ? undefined : value, z.string().regex(/^[0-9a-f]{64}$/iu).optional()),
  MEETING_EVIDENCE_RETENTION_DAYS: z.preprocess((value) => value === "" ? undefined : value, z.coerce.number().int().min(31).max(3650).default(365)),
  MEETING_EGRESS_SPOOL: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("/").optional()),
  MEETING_SFU_STATE_DIR: z.preprocess((value) => value === "" ? undefined : value, z.string().startsWith("/").optional()),
  MEETING_SFU_STATE_READONLY: z.preprocess((value) => value === "" ? undefined : value, z.coerce.boolean().optional()),

  SURREAL_URL: z.string().min(1),
  SURREAL_NS: z.string().min(1).default("main"),
  SURREAL_ROOT_USER: z.string().min(1),
  SURREAL_ROOT_PASS: z.string().min(1),
  SURREAL_LOG_QUERIES: z.string().optional(),
  CONTENT_DATABASE: z.string().regex(/^[a-z][a-z0-9_]*$/u).default("platform_content"),
  CONTENT_PUBLISHER_SECRET: z.string().min(32).optional(),

  OIDC_ISSUER: z.string().url(),
  OIDC_JWKS_URL: z.string().url(),
  OIDC_AUDIENCE: z.string().min(1),
  // 独立运营端 / 内容 MCP 的 audience；生产环境由 IdP 单独注册资源标识。
  OIDC_OPS_AUDIENCE: z.string().min(1).optional(),
  /** 运营 SPA 的 public client；后端只代理该 client 的 PKCE token exchange。 */
  OIDC_OPS_CLIENT_ID: z.string().min(1).optional(),
  OIDC_REMOTE_CLIENT_ID: z.string().min(1).optional(),
  PLATFORM_OPERATOR_TEST_MANAGERS: z.string().optional(),
  /** 逗号分隔的 agent subject：登记为 kind=agent 运营主体，只授 test.provision（运营 MCP 测试物料自助）。 */
  PLATFORM_OPERATOR_TEST_AGENTS: z.string().optional(),
  /** 测试物料自助允许开通的邮箱正则（整串匹配）；未配置则自助开通关闭。 */
  TEST_KIT_EMAIL_PATTERN: z.preprocess(value => value === "" ? undefined : value, z.string().min(1).optional()),
  /** 每个 agent 同时持有的未到期测试账号上限，默认 10。 */
  TEST_KIT_MAX_ACTIVE: z.coerce.number().int().min(1).max(50).default(10),
  TEST_KIT_EXPIRY_APPROVED_HOLDS_SHA256: z.string().optional(), // must match the operator's reviewed preview; not a secret
  TEST_KIT_EXPIRY_PROTECTED_SLUGS: z.string().optional(), // operator-confirmed persistent fixtures; no default for apply
  TEST_KIT_EXPIRY_MODE: z.string().optional(), // only exact approved enables the daily destructive sweep
  TEST_SUBJECT_REAPER_INTERVAL_SEC: z.coerce.number().int().min(60).default(6 * 3600),
  /** 受保护测试夹具邮箱（逗号分隔，忽略大小写）：purge 默认拒绝，服务端自动续期。 */
  TEST_KIT_PROTECTED_EMAILS: z.preprocess(
    value => typeof value === "string" && value.trim() !== "" ? value.split(",").map(s => s.trim()).filter(Boolean) : undefined,
    z.array(z.string().email()).optional(),
  ),
  // 登记的合成监控主体（逗号分隔 subject id）：服务端每轮距到期不足 15 天自动续期，失败走 ops_alert。
  TEST_KIT_MONITOR_SUBJECTS: z.preprocess(
    value => typeof value === "string" && value.trim() !== "" ? value.split(",").map(s => s.trim()).filter(Boolean) : undefined,
    z.array(z.string().min(1)).optional(),
  ),
  /** 运营和测试物料自助开通 workspace 的容量修订。 */
  TEST_SUBJECT_QUOTA_PLAN_REVISION: z.string().default(DEFAULT_TEST_SUBJECT_QUOTA_PLAN_REVISION),
  // 运营端登出撤销 access/refresh token 的 RFC 7009 端点；缺省按 issuer 推导 /revoke。
  OIDC_REVOKE_ENDPOINT: z.string().url().optional(),
  OIDC_CLIENT_ID: z.string().min(1).optional(),
  OIDC_CLIENT_SECRET: z.string().min(1).optional(),
  OIDC_TOKEN_ENDPOINT: z.string().url().optional(),
  // 运营端的 OAuth access token 在每次 MCP 调用时通过此端点确认未被撤销；
  // 缺省时按 issuer 的 RFC 7662 相对端点推导。
  OIDC_INTROSPECTION_ENDPOINT: z.string().url().optional(),
  OIDC_TOKEN_AUTH_METHOD: z.enum(["client_secret_basic", "client_secret_post"]).default("client_secret_basic"),
  /** 后端 IdP 请求（token / jwks / revoke / scope）的超时（毫秒），默认 15s。 */
  OIDC_UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().default(DEFAULT_OIDC_UPSTREAM_TIMEOUT_MS),

  IDP_HOOK_SECRET: z.string().min(8),
  IDP_SCOPE_API_URL: z.string().url().optional(),

  // G2 运营代办开通：server → IdP 可吊销 service principal（scopes:
  // tenant.read / user.read / user.provision）。生产由
  // ORIGIN_ENV_IDP_PROVISION_TOKEN → server.env 的 IDP_PROVISION_TOKEN，
  // 仅作初始装配/应急兜底；_system.platform_secret 密封行存在时一律优先
  //（免部署轮换的现行值）。两者皆无 /api/ops/invitations 返回
  // invite-idp-not-configured（fail closed）。
  // 禁止配置人类 admin 密码（IDP_ADMIN_EMAIL / IDP_ADMIN_PASSWORD）。
  IDP_ADMIN_BASE_URL: z.string().url().optional(),
  IDP_PROVISION_TOKEN: z.string().min(1).optional(),
  IDP_ADMIN_TENANT: z.string().min(1).optional(),
  // 平台密封密钥仓的 AES-256-GCM 主密钥（64 hex / 32 bytes）：解封 _system
  // .platform_secret 中的运行时密文（如轮换后的 provision token）。只存在
  // 于 server 进程环境（ORIGIN_ENV_PLATFORM_SECRET_KEY → server.env），
  // 缺省时密封仓不可用：token 源回退 IDP_PROVISION_TOKEN，轮换端点返回 503。
  PLATFORM_SECRET_KEY: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),

  // 逗号分隔的 OIDC subject 列表；启动时 upsert 进 _system.system_admin。
  // 当前 MVP 中该表非空即开启创建 workspace 能力，不做逐 subject 授权。
  SYSTEM_ADMIN_SUBJECTS: z.string().optional(),

  // 首次部署可选的运营主体 bootstrap；必须同时配置能力，且只补缺失记录，不会
  // 自动重新启用已禁用的主体或已撤销的能力。能力名以逗号分隔。
  PLATFORM_OPERATOR_SUBJECTS: z.string().optional(),
  PLATFORM_OPERATOR_CAPABILITIES: z.string().optional(),
  PLATFORM_OPERATOR_DISPLAY_NAME: z.string().min(1).optional(),
  PLATFORM_OPERATOR_GRANTOR_SUBJECT: z.string().min(1).optional(),

  // 逗号分隔的可选模板包；空配置保持通用工作区，不播种垂直模板。
  WORKSPACE_RESERVE_ENABLED: z.enum(["on", "off"]).default("on"),
  WORKSPACE_TEMPLATE_PACKS: z
    .string()
    .optional()
    .transform((value) => [...new Set((value ?? "").split(",").map((name) => name.trim()).filter(Boolean))]),

  RECONCILE_INTERVAL_SEC: z.coerce.number().int().positive().default(3600),

  // 漏斗埋点（任务 d70c3748）：工作区标识 HMAC-SHA256 的密钥。未配置时聚合任务
  // 只重算不写入（无密钥哈希可枚举还原，见 funnel/hash.ts）。生产经 ORIGIN_ENV_FUNNEL_HASH_KEY 下发。
  // 空串等价未配置：docker-compose 用 env_file: .env.example 注入 `FUNNEL_HASH_KEY=`，
  // 不预处理的 min(16) 会让本地栈 server 起不来（同 INTERNAL_AI_COMPANY_STATUS_URL 惯例）。
  FUNNEL_HASH_KEY: z.preprocess(value => value === "" ? undefined : value, z.string().min(16).optional()),

  // 虚拟员工 runtime（VER06）：会话续约点必须低于 employee access 的 session
  // DURATION（1h）；关停 deadline 之外另给 abort 宽限；启动 reconcile 有界并发。
  EMPLOYEE_SESSION_RENEW_AFTER_SEC: z.coerce.number().int().positive().default(2700),
  EMPLOYEE_RUNTIME_SHUTDOWN_DEADLINE_MS: z.coerce.number().int().positive().default(30000),
  EMPLOYEE_SHUTDOWN_ABORT_GRACE_MS: z.coerce.number().int().positive().default(5000),
  EMPLOYEE_STARTUP_RECONCILE_CONCURRENCY: z.coerce.number().int().positive().default(4),
  // 员工 reconcile 唤醒模式：live=每工作区一条 LIVE 订阅；poll=降级回固定间隔轮询（不注册 LIVE）。
  EMPLOYEE_RECONCILE_MODE: z.enum(["live", "poll"]).default("live"),
  // LIVE 订阅总数上限：12-03 TiKV 心跳风暴防护，溢出工作区自动降级轮询。
  EMPLOYEE_RECONCILE_MAX_SUBSCRIPTIONS: z.coerce.number().int().positive().default(256),

  MASTRA_OBSERVABILITY_RETENTION_DAYS: z.coerce.number().int().positive().max(3650).default(30),
  // Mastra EE 遥测（PostHog，us.posthog.com）的开关。"1" 关闭；缺省关闭，只有显式写 "0" 才允许外发。
  MASTRA_TELEMETRY_DISABLED: z.enum(["0", "1"]).default("1"),

  // AI 模型 provider / model / key（生产装配 AiChatService 用；三个齐备才接线，否则 /api/chat 返回 501）。
  AI_PROVIDER: z.string().min(1).optional(),
  AI_MODEL: z.string().min(1).optional(),
  AI_API_KEY: z.string().min(1).optional(),
  AI_DELIVERY_KEY: z.string().regex(/^[a-fA-F0-9]{64}$/).optional(),
  INTERNAL_AI_COMPANY_STATUS_URL: z.preprocess(value => value === "" ? undefined : value, z.string().url().optional()),
  AI_BASE_URL: z.string().url().optional(),
  // FV06 受控目录认证探针（零推理）：默认关闭。开启前须另有上线审批确认影响主体，
  // 且探针只读固定目录端点，不证明推理权限、免费计费或流式兼容。
  INTERNAL_AI_ENDPOINT_PROBE_ENABLED: z.enum(["0", "1"]).default("0"),
  // 探针临时授权（单主体、≤30 分钟、可撤回）：部署配置的授予主体与被授权主体。
  // 空串等价未配置；两者必须同时配置且不能相同；不写入永久 capability CSV。
  ENDPOINT_PROBE_TEMPORARY_GRANTOR_SUBJECT: z.preprocess(value => value === "" ? undefined : value, z.string().min(1).max(200).optional()),
  ENDPOINT_PROBE_TEMPORARY_GRANTEE_SUBJECT: z.preprocess(value => value === "" ? undefined : value, z.string().min(1).max(200).optional()),

  // 资源保存确认动作的 embedding provider key（与 chat 模型设置分离；openai-compatible）。
  // 未配置时：无 profile 的 workspace 照常保存（embedding disabled），有 profile 的保存会失败。
  EMBEDDING_API_KEY: z.string().min(1).optional(),

  // TypeSafe 决策模型（System One / Jev）：意图分类的单意图捷径。key 缺省即纯 LLM 分类。
  // 空串与哨兵值 UNSET 一律按未配置处理：发布端以 UNSET 删除主机上的键，
  // 进程侧即使读到 KEY=UNSET 也不启用 Jev（兜底，防旧发布脚本写残值）。
  TYPESAFE_API_KEY: z.preprocess(
    (value) => (value === "" || value === "UNSET" ? undefined : value),
    z.string().min(1).optional(),
  ),
  JEV_MODEL: z.string().min(1).default("jev-latest"),
  JEV_CONFIDENCE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.75),
  JEV_TIMEOUT_MS: z.coerce.number().int().positive().default(1500),

  // 债权人令牌入口：pepper 用于 token 哈希与门户会话 HMAC；缺省时 mint/open 返回 501。
  CLAIMS_PORTAL_TOKEN_PEPPER: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().min(32).optional(),
  ),
  // 债权申报附件 R2（S3 兼容）。五个键必须齐备才算配置；缺任一则上传/下载 501。
  CLAIMS_ATTACHMENT_ACCOUNT_ID: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().min(1).optional(),
  ),
  CLAIMS_ATTACHMENT_ACCESS_KEY_ID: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().min(1).optional(),
  ),
  CLAIMS_ATTACHMENT_SECRET_ACCESS_KEY: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().min(1).optional(),
  ),
  CLAIMS_ATTACHMENT_BUCKET: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().min(1).optional(),
  ),
  CLAIMS_ATTACHMENT_ENDPOINT: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.string().min(1).optional(),
  ),
}).superRefine(({
  PADDLE_ENVIRONMENT, PADDLE_API_KEY, PADDLE_WEBHOOK_SECRET, PADDLE_LIVE_AUTO_PROVISION,
  OPS_ALERT_COMPANY_URL, OPS_ALERT_COMPANY_KEY,
}, context) => {
  if (Boolean(OPS_ALERT_COMPANY_URL) !== Boolean(OPS_ALERT_COMPANY_KEY)) {
    context.addIssue({
      code: "custom",
      path: ["OPS_ALERT_COMPANY_URL"],
      message: "OPS_ALERT_COMPANY_URL 与 OPS_ALERT_COMPANY_KEY 必须一起配置",
    });
  }
  if (!PADDLE_ENVIRONMENT && !PADDLE_API_KEY && !PADDLE_WEBHOOK_SECRET) return;
  if (!PADDLE_ENVIRONMENT || !PADDLE_API_KEY || !PADDLE_WEBHOOK_SECRET) {
    context.addIssue({
      code: "custom",
      path: ["PADDLE_ENVIRONMENT"],
      message: "PADDLE_ENVIRONMENT、PADDLE_API_KEY 与 PADDLE_WEBHOOK_SECRET 必须一起配置",
    });
    return;
  }
  if (PADDLE_ENVIRONMENT === "production" && PADDLE_LIVE_AUTO_PROVISION === "on"
    && (!OPS_ALERT_COMPANY_URL || !OPS_ALERT_COMPANY_KEY)) {
    context.addIssue({
      code: "custom",
      path: ["PADDLE_LIVE_AUTO_PROVISION"],
      message: "Paddle 正式环境自动开通需要配置公司系统运营告警出口",
    });
  }
  const prefix = PADDLE_ENVIRONMENT === "sandbox" ? "pdl_sdbx_apikey_" : "pdl_live_apikey_";
  if (!PADDLE_API_KEY.startsWith(prefix) || PADDLE_API_KEY.length === prefix.length) {
    context.addIssue({
      code: "custom",
      path: ["PADDLE_API_KEY"],
      message: "Paddle API key 前缀与 PADDLE_ENVIRONMENT 不匹配",
    });
  }
});

export type ServerEnv = z.infer<typeof EnvSchema>;

export function loadEnv(input: NodeJS.ProcessEnv = process.env): ServerEnv {
  const parsed = EnvSchema.safeParse(input);
  if (parsed.success) return parsed.data;

  const details = parsed.error.issues.map((issue) => ({
    path: issue.path.join("."),
    message: issue.message,
  }));

  console.error("[env] invalid configuration", details);
  process.exitCode = 1;
  throw new Error("Invalid server environment configuration");
}

export let env = loadEnv();
// Mastra 在调用时读取 process.env.MASTRA_TELEMETRY_DISABLED；写回同一个解析值，避免 schema 默认值与运行时不一致。
process.env.MASTRA_TELEMETRY_DISABLED = env.MASTRA_TELEMETRY_DISABLED;

export function overrideEnv(updates: Partial<ServerEnv>) {
  env = { ...env, ...updates };
}
