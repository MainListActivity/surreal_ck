# ADR · 单租户自部署包

- **状态**：Accepted
- **决策依据**：[一键交付 PRD](../../.scratch/one-click-delivery/PRD.md)、[产品决策 O5、O6、D9–D16](../../.scratch/product-decisions.md)、[定价 §2.4](../../.scratch/pricing/PRICING.md#24-许可证技术口径影响一键交付-prd)

自部署版把应用、媒体和业务存储落在客户控制的主机上，沿用托管 ma_hono 的登录能力。首版采用单主机 Compose 和短期 SSH 访问，客户接管后独立运行。现有 SaaS 继续使用 Cloudflare Pages、edge Worker、Bun origin、共享 SurrealDB fork 和现有 IdP 租户。

## 1. 客户侧拓扑

- 同一台 Linux 主机运行 Caddy、Bun server、Web 静态资源、SurrealDB fork（认证的 RocksDB 后端）、LiveKit SFU 和 coturn。Caddy 自动签发和续期 TLS，承载 Web、`/api/*`（含 IdP default-scope hook）、应用 WebSocket、`/health` 和数据库的 `wss://<客户应用域名>/rpc`。保留 SPA 路由回退，数据库反代仅开放 `/rpc` 的 WebSocket。交付包的范围到客户应用为止，edge Worker、营销站、ops 控制台、交付服务均在公司侧。
- 浏览器通过 TLS 反代直连 fork，工作区仍按 database 隔离。工作簿和表的 CRUD、LIVE、DDL 走现有数据库 access 和 PERMISSIONS。Bun 在私网连数据库，按现有用途区分调用者、虚拟员工、publisher 与 root 维护会话。数据库和 Bun 的容器端口留在私网。[前端直连 ADR](frontend-direct-connect.md) · [工作区 database ADR](workspace-as-database.md)
- SFU 与 TURN 使用客户 DNS 和公网地址。独立 HTTPS 信令域名仅开放 `GET /api/meeting/sfu/signal/rtc` 和 `GET /api/meeting/sfu/signal/rtc/validate`，经 Bun 验证会话后转发。LiveKit 管理 API 与 webhook 留在私网。防火墙按部署计划开放 80/443、经核对的 SFU 与 TURN 监听及中继端口段（含 UDP），SSH 访问仅对交付出口 IP 临时开放。启用录制和存证时使用独立 Egress 暂存与加密存证卷。[会议架构与存证 ADR](meeting-architecture-and-evidence.md)
- 自带服务器（SSH）首日可用，默认 Ubuntu 24.04，兼容 Ubuntu 22.04 和 Debian 12。后续 OpenTofu 负责 AWS、Google Cloud、Azure、阿里云的前置资源，输出仍交给同一 SSH 部署器。规格档为 S（4 vCPU / 8 GB / 100 GB）、M（8 / 16 / 200）、L（16 / 32 / 500），默认推荐 S（D13、D14）。欧盟账单国家在指定欧盟代表前只提供自部署版（D10）。中国客户优先客户自有阿里云，境内主机使用客户已备案域名，否则选香港（D11）。

## 2. 托管身份与首个管理员

每个客户部署绑定一个 ma_hono 独立租户（O5），issuer 为 `https://o.maplayer.top/t/<tenant>`。客户登录和换发依赖托管 IdP 可用。IdP 处理邮箱、姓名等账号信息，并通过 hook 取得登录所需的 workspace 标识和 access。业务数据存储、成员关系和角色归客户部署，身份处理边界需写入自部署版 DPA 和子处理者清单。

| 操作 | 开通接口与检查点 |
| --- | --- |
| 建租户 | 公司侧开通适配以 `order_id` 为幂等键，按订单预留 slug。调用 ma_hono 管理接口 `POST /admin/tenants`，保存 tenant ID、slug 和 issuer，后续写入前按 ID 回读并核对归属。已付款或已人工确认的订单才可进入开通。 |
| 注册 OIDC 客户端 | `POST /admin/tenants/:tenantId/clients` 注册 Web public client（Authorization Code + PKCE）和 server confidential client。回调精确绑定 `https://<客户应用域名>/auth/callback`。配置部署专用 audience、JWKS、token、introspection、scope endpoint 和 Web claim hook，沿用 `db` / `ac` 与 `RL=["Owner"]` 契约。只把该租户 public client ID 写入 Web，confidential client secret 通过受保护通道注入客户 server。hook secret 由客户主机生成，受保护地配置到 IdP 客户端。 |
| 初始化管理员 | 使用 `POST /admin/tenants/:tenantId/users` 开通首个账号，持久化返回的 subject。客户主机先通过现有 workspace 生命周期初始化 `_system`、首个工作区和管理员索引，随后探测 HTTPS、数据库、原生配额和该 subject 的 default-scope，成功才经受控渠道交接 IdP 一次性激活链接。链接属于凭证，报告只记录交接状态或引用。 |
| 失败恢复 | 先按订单检查点回读再重试。只有归属已核实且尚未交接的本单资源可以补偿。撤销未激活账号的开通（有撤销凭证时用 `/users/cancel-provision`），再按 `DELETE /admin/tenants/:tenantId/clients/:clientId` 撤销本单客户端，最后按 `DELETE /admin/tenants/:tenantId` 清理本单新建的空租户。归属不明、存在已激活账号或已交接时停在人工处理态，保留已提交的业务数据。未激活账号在链接遗失或到期时可显式重签发。 |

现有 SaaS `IDP_PROVISION_TOKEN` 的 service principal 只具备租户读取和用户开通权限。自动建租户、客户端管理和回滚需要 ma_hono 提供独立、按订单约束、可吊销的机器权限，属于跨仓契约。首版人工交付可由授权运营人员在 IdP 管理端预建测试租户、客户端和未激活账号，部署器消费订单绑定的结果。人类管理员凭证留在 IdP 管理端。

## 3. 模型、转写和原生配额

- AI、embedding、会议转写和纪要使用客户同意的模型服务，优先选客户自有云账户的 Bedrock、Vertex AI、Azure OpenAI 或阿里云百炼（D12）。首版复用已支持的 provider，客户在主机侧配置自有 API Key 或服务账号及可选 endpoint。转写和纪要分别按现有 provider 能力开启，缺少对应凭据时保持关闭。模型请求只发往客户配置并授权的服务，关闭公司内部 AI、公司探针和外发遥测。
- 保留 fork 原生配额能力、认证门禁、策略下发、用量和数据库强制执行。工作区的资源权益来自客户部署内的固定默认策略和本地容量配置。首版对业务 table、field、record 使用原生 `unlimited` 策略，客户可按容量配置有限上限。SaaS 订阅、试用、欠费保留态和计量型 AI / 转写额度不参与自部署版的权益解析。客户主机的实际容量和会议房间并发继续受各自的技术限制。
- 软件许可一次性买断、用户数不限。许可证席位没有配置项，原生配额只管理数据库资源，`MEETING_SFU_MAX_SEATS` 只管理单场会议容量。许可证续费状态不进入这两类策略。

## 4. 永久许可、退款与升级

- 许可证载荷只有 `licensee`、`license_id`、`updates_until`，由公司签发系统使用 Ed25519 签名。签发私钥只在公司签发系统，客户软件内置可信公钥。软件启动离线校验签名及 `license_id` 与本地安装记录是否匹配。首次安装由订单绑定该 ID，重装或迁移时保留该绑定。缺失、签名不合法或 ID 不匹配时拒绝启动，保留客户数据和备份。
- 使用许可无到期日，因而无需运行宽限期。支持期到期后，已有版本照常启动并保留全部功能与数据访问。升级时由部署器检查签名发布元数据中的目标版本发布日期，只有日期 `≤ updates_until` 才能执行。超出时提示续费并保留当前版本，续费以同一 `license_id` 的新签名许可更新升级资格。运行时不依赖许可证服务。
- 年度支持的已付款交易绑定原 `delivery_order`。按时续费（含截止日当天）从原升级截止日顺延一个公历年。支持中断后补缴从补缴的 UTC 付款日顺延一个公历年，中断期不追溯补齐。闰日顺延至次年二月末。同一交易只延长一次。续费退款和拒付留审计记录，已签发的离线许可证继续有效。 [签发与续费手册](../runbooks/self-host-license-issuance.md)
- 交付失败且客户放弃重试，或成功交付后 14 天内申请退款，按 D9 全额退款。公司侧停止该许可的交付和升级资格，由客户按条款删除部署。离线软件无法接收即时撤销，退款处理需记录客户确认和清理状态。若需停用 IdP 租户，按单独确认的身份清理流程执行。

## 5. 安装、镜像、备份和接管

- 首装按 `order_id` 持久化检查点，重跑回读现有镜像、配置、卷和首个管理员，避免重置凭证或覆盖业务数据。数据库 root 密码、内容 publisher/平台密封密钥、AI 交付加密密钥、会议存证及媒体密钥由主机生成并持久保存。IdP 签发的 client secret 和客户提供的组件凭据按各自协议装配，只进入需要它们的进程。健康检查需验证 `/health`、数据库就绪、fork 能力契约和 RocksDB 认证，再交接。收尾撤销我方公钥、移除 22 端口的交付来源规则并销毁临时凭证，保留客户自有运维通道。
- 所有运行镜像按发布清单里的不可变 digest 固定，SurrealDB fork 必须可追溯到通过验收的发布 receipt。中国地域优先同步到客户所在云镜像仓库（如 ACR），核对目标架构的 OCI manifest digest 与源 receipt 一致。备选通过 SSH 传输镜像包，装载前验证可信发布清单中绑定的源 manifest、目标架构、归档 SHA-256 和预期镜像配置 digest，装载后再核对实际镜像 ID。`docker load` 不保证保留 registry digest，不能用 tag 或 tar 哈希单独代替 manifest 校验。任一校验失败均不启动。[原生配额发布手册](../runbooks/native-quota-release-cutover.md)
- 默认定时备份到客户存储桶。覆盖可恢复的数据库快照、持久配置、许可证和启用的附件/存证。密钥由客户单独保管，恢复时校验数据与密钥匹配。交付报告记录备份目标、最近成功时间和恢复入口。
- 升级按 D16 在客户确认的维护窗口执行。客户每次重新授予临时 SSH 权限，部署器先检查升级资格和可恢复备份，再切换目标镜像并验收。无迁移的回滚可切回旧镜像，涉及数据格式或 schema 迁移时按发布手册恢复匹配的快照和版本。后续再评估客户主机上的拉取式升级代理。

## 6. 公司侧交付服务与订单身份

- `deployer/` 是 Bun + TypeScript workspace 包，独立 CLI 先支持人工自带服务器交付，云开通接入 OpenTofu（D15）。公司侧与现有生产同机，独立系统用户、systemd 单元、状态目录和 secret 文件。目录 `0700`、文件 `0600`，启用 `NoNewPrivileges`、`ProtectSystem=strict`、`PrivateTmp` 等限制，只开放必要的写路径和网络访问。共用故障域及固定公网出口 IP（O6），换 IP 前确认没有在途订单。
- 浏览器以交付服务的 X25519（age）公钥按单加密凭证，凭证密文及解密材料只进交付服务的私有目录。订单结束或 72 小时未确认时删除密文及对应数据密钥。每单一次性 Ed25519 SSH 私钥只在交付进程内存或该目录的加密存储中使用。订单审计记录步骤、时间、结果码和脱敏的命令摘要，密钥和激活链接不进入数据库、日志、AI 上下文、错误上报及报告附件。
- `delivery_order` 位于公司 `_system`（issue 03）。交付服务的数据库身份为**无数据库账号**。它持独立、可吊销的交付应用凭证，调用 Bun 内部订单控制面接口。接口按订单、状态转换和计划确认范围授权，只允许读取最小订单投影、领取执行、提交检查点及脱敏审计。支付 webhook 只写支付事实，Bun 复用受限边界内的 `_system` root 维护会话执行订单控制面事务。交付服务和客户实例均不获得公司 SurrealDB 凭证。

## 7. 与 SaaS 的配置对照

下表以根目录 [`.env.example`](../../.env.example) 为基线。共享表示两种形态沿用同一键和语义，认证、域名、密钥和存储值每个部署单独配置。自部署版构建或装配静态资源时只使用公开的 `VITE_*` 值，私有配置由客户主机维护。表中停用或留空的能力需在后续实现中有显式门禁，不能只靠 Web 隐藏入口。

| 范围与现有键 | SaaS | 自部署版 |
| --- | --- | --- |
| 进程和生命周期（共享）<br>`PORT`、`NODE_ENV`、`SERVER_BACKGROUND_WORKERS`、`SERVER_SHUTDOWN_DRAIN_MS`、`RECONCILE_INTERVAL_SEC`、`EMPLOYEE_SESSION_RENEW_AFTER_SEC`、`EMPLOYEE_RUNTIME_SHUTDOWN_DEADLINE_MS`、`EMPLOYEE_SHUTDOWN_ABORT_GRACE_MS`、`EMPLOYEE_STARTUP_RECONCILE_CONCURRENCY`、`WORKSPACE_TEMPLATE_PACKS` | 公司源站按环境装配，可有发布桥接进程 | 单主机正式进程使用 `production` / `on`，模板包按客户选择 |
| 数据库和内容（共享）<br>`SURREALDB_NATIVE_QUOTA_IMAGE`、`SURREAL_URL`、`SURREAL_NS`、`SURREAL_ROOT_USER`、`SURREAL_ROOT_PASS`、`SURREAL_LOG_QUERIES`、`CONTENT_DATABASE`、`CONTENT_PUBLISHER_SECRET` | 公司 receipt、私网连接和凭证，生产关闭查询日志 | 同一 fork/receipt 门禁，客户私网、实例独立凭证与本地内容库，关闭查询日志。首版仅使用本地内容库 |
| OIDC（共享协议，分叉租户）<br>`OIDC_ISSUER`、`OIDC_JWKS_URL`、`OIDC_AUDIENCE`、`OIDC_CLIENT_ID`、`OIDC_CLIENT_SECRET`、`OIDC_TOKEN_ENDPOINT`、`OIDC_INTROSPECTION_ENDPOINT`、`OIDC_TOKEN_AUTH_METHOD`、`OIDC_UPSTREAM_TIMEOUT_MS`、`IDP_SCOPE_API_URL`、`IDP_HOOK_SECRET` | 公司 `ck` 租户与公司域名回调/hook | 独立租户、部署专用 audience、confidential client 与客户域名 hook，沿用超时和鉴权语义 |
| 初始化与运营（分叉）<br>`SYSTEM_ADMIN_SUBJECTS`、`PLATFORM_SECRET_KEY`、`IDP_ADMIN_BASE_URL`、`IDP_ADMIN_TENANT`、`IDP_PROVISION_TOKEN`、`OIDC_OPS_AUDIENCE`、`OIDC_OPS_CLIENT_ID`、`OIDC_REMOTE_CLIENT_ID`、`PLATFORM_OPERATOR_SUBJECTS`、`PLATFORM_OPERATOR_CAPABILITIES`、`PLATFORM_OPERATOR_DISPLAY_NAME`、`PLATFORM_OPERATOR_GRANTOR_SUBJECT`、`PLATFORM_OPERATOR_TEST_MANAGERS`、`PLATFORM_OPERATOR_TEST_AGENTS`、`TEST_KIT_EMAIL_PATTERN`、`TEST_KIT_MAX_ACTIVE`、`TEST_SUBJECT_REAPER_INTERVAL_SEC`、`TEST_SUBJECT_QUOTA_PLAN_REVISION` | 公司运营、代办、测试物料和创建开关按需配置 | 本地生成 `PLATFORM_SECRET_KEY`，在本地初始化首个管理员。`SYSTEM_ADMIN_SUBJECTS` 默认留空（表非空会向全部已登录真人开启创建权限）。公司运营/IdP 管理凭证及测试入口不下发 |
| Web（共享构建接口，分叉端点）<br>`VITE_API_BASE_URL`、`VITE_SURREAL_URL`、`VITE_SURREAL_LOG_QUERIES`、`VITE_OIDC_ISSUER`、`VITE_OIDC_AUDIENCE`、`VITE_OIDC_CLIENT_ID`、`VITE_OIDC_REDIRECT_URI`、`VITE_MEETING_STREAM_ORIGIN` | Pages、公司 API/数据库端点和 public client | Caddy 同源 `/api`、客户域名 WSS `/rpc` 和回调，独立租户 public client，关闭查询日志。会议状态流复用应用同源 |
| 媒体（共享接口，分叉基础设施）<br>`TURN_SHARED_SECRET`、`TURN_URLS`、`STUN_URLS`、`TURN_CREDENTIAL_TTL_SECONDS`、`MEETING_GUEST_ORIGIN`、`MEETING_GUEST_TRUST_PROXY`、`MEETING_SFU_PRIVATE_URL`、`MEETING_SFU_SIGNAL_URL`、`MEETING_SFU_APP_ORIGIN`、`MEETING_SFU_KEY`、`MEETING_SFU_SECRET`、`MEETING_SFU_MAX_SEATS` | 公司托管媒体地址、密钥和站点信任设置 | 客户域名、独立信令 origin、私网 SFU 和主机生成的密钥。`MEETING_GUEST_TRUST_PROXY=0` |
| 名册与证据（共享接口，分叉存储）<br>`MEETING_ROSTER_ORIGIN`、`MEETING_ROSTER_PEPPER`、`MEETING_EVIDENCE_DIR`、`MEETING_EVIDENCE_MASTER_KEY`、`MEETING_EVIDENCE_RETENTION_DAYS`、`MEETING_EGRESS_SPOOL` | 公司存证域和保留策略 | 客户入口、独立加密卷、本地密钥与客户保留策略 |
| AI 与转写（共享接口，分叉凭证）<br>`AI_PROVIDER`、`AI_MODEL`、`AI_API_KEY`、`AI_BASE_URL`、`AI_DELIVERY_KEY`、`EMBEDDING_API_KEY`、`MASTRA_OBSERVABILITY_RETENTION_DAYS`、`MASTRA_TELEMETRY_DISABLED`、`MEETING_TRANSCRIBE_PROVIDERS`、`MEETING_TRANSCRIBE_LANGUAGE`、`MEETING_OPENAI_API_KEY`、`MEETING_OPENAI_TRANSCRIBE_MODEL`、`MEETING_GOOGLE_SA_JSON`、`MEETING_GOOGLE_LOCATION`、`MEETING_GOOGLE_TRANSCRIBE_MODEL`、`MEETING_MINUTES_MODEL` | 公司配置模型、转写和预算 | 客户选择 provider、提供凭证。本地生成 `AI_DELIVERY_KEY`，`MASTRA_TELEMETRY_DISABLED=1` |
| 债权入口（共享接口，分叉存储）<br>`CLAIMS_PORTAL_TOKEN_PEPPER`、`CLAIMS_ATTACHMENT_ACCOUNT_ID`、`CLAIMS_ATTACHMENT_ACCESS_KEY_ID`、`CLAIMS_ATTACHMENT_SECRET_ACCESS_KEY`、`CLAIMS_ATTACHMENT_BUCKET`、`CLAIMS_ATTACHMENT_ENDPOINT` | 公司管理入口及附件桶 | 按客户启用，独立 pepper 和客户附件桶，凭证由客户管理 |
| 边缘、商业与公司内部接口（分叉）<br>`EDGE_PROXY_SECRET`、`TURNSTILE_HOSTNAMES`、`TURNSTILE_SECRET`、`VITE_TURNSTILE_SITEKEY`、`PUBLIC_TURNSTILE_SITEKEY`、`TRIAL_REQUEST_ORIGIN`、`TRIAL_FEEDBACK_URL`、`FUNNEL_HASH_KEY`、`PADDLE_ENVIRONMENT`、`PADDLE_API_KEY`、`PADDLE_WEBHOOK_SECRET`、`INTERNAL_AI_ENDPOINT_PROBE_ENABLED`、`ENDPOINT_PROBE_TEMPORARY_GRANTOR_SUBJECT`、`ENDPOINT_PROBE_TEMPORARY_GRANTEE_SUBJECT`、`INTERNAL_AI_COMPANY_STATUS_URL` | 公司 Edge、营销、结账、试用、漏斗与内部 AI 接口 | 客户包停用这些依赖。Paddle 付款及订单留在公司侧，客户包不接收 webhook |
| 托管数据留存（分叉）<br>`LEGAL_RETENTION_MODE` | 托管订阅结束后的数据清理，默认 `dry-run`，核验导出交接证据后才启用 `enforce` | 停用托管清理循环，客户按自有数据留存策略管理工作区。支持期结束保持全部数据访问 |

后续交付配置需表达部署形态、客户应用和信令域名、签名发布清单及镜像摘要、许可证文件与安装绑定、备份目标与调度、可选镜像归档。交付凭证和订单接口属于 `deployer/` 独立配置。具体键名由实现同步到对应示例，以上新增参数当前未出现在 `.env.example`。

## 8. 待确认

- ma_hono 确认自动建租户和客户端所需的机器权限、订单约束与补偿接口。此前用人工创建的独立租户验收 SSH 通道。
- 首批客户实测确认 S 档容量、媒体端口、备份调度和恢复目标。客户确认模型出站范围、备份桶访问权限以及退款后的身份清理范围。
