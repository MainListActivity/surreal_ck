# 自部署客户 IdP 开通与交付

新订单由交付服务为每单创建独立租户、OIDC 客户端和首个管理员，并用管理员的 subject 初始化客户工作区。已人工预建的存量订单可继续使用本页后半部分的受限交接文件。

## 自动开通的服务配置

仅在公司侧交付服务进程配置下列项。凭据文件由该进程用户读取，权限为 `0600` 或只读的 `0400`。使用受控凭证存储或 systemd 凭据文件挂载。交付流程只把本单的客户端和 hook 密钥配置到需要它们的服务，管理凭据留在公司侧。

| 配置项 | 用途 |
| --- | --- |
| `DEPLOYER_MA_HONO_ORIGIN` | ma_hono OIDC 与管理 API 的 HTTPS origin。生产使用 `https://o.maplayer.top`，测试使用隔离的 IdP。 |
| `DEPLOYER_MA_HONO_TOKEN_FILE` | 可独立撤销的 ma_hono service-principal bearer 文件。自动开通仅需 `delivery.identity.provision`。单独运行停用预览可使用仅有 `delivery.identity.read` 的凭据。 |
| `DEPLOYER_DELIVERY_CONTROL_ORIGIN` | 仅 SSH 交付 CLI 使用的订单控制面地址。同机可使用 `http://127.0.0.1:8080`，跨主机使用受信 HTTPS origin。 |
| `DEPLOYER_DELIVERY_CONTROL_TOKEN_FILE` | 仅 SSH 交付 CLI 使用的订单控制面 bearer 文件，用于领取和续约。 |

ma_hono 的交付权限限于 `/admin/self-host-deliveries/:slug` 的查验和三项开通操作，可处理专用 `byoc-` 命名空间中由该接口创建的租户。无需授予通用的 `tenant.write`、`client.write`、`user.write`、签名密钥轮换或停用权限。由获授权的人类管理员按 ma_hono 的 service principal 流程签发、保管及撤销凭据。生产凭据纳入正式启用流程，自动开通不读写 GitHub Environment。 [ma_hono 权限与 API](https://github.com/MainListActivity/ma_hono/blob/main/docs/admin-service-principals.md#自部署订单身份开通)

## 自动开通与安装

1. 确认订单已付款且客户已确认交付计划。使用经核验的客户应用域名和首个管理员资料；管理员邮箱由交付流程从已确认的订单联系人取得。客户域名须使用 ma_hono 可访问的公开 HTTPS。签名发布清单和 Web 构建沿用同一组公开 OIDC 参数，可在开通之前生成。

   ```bash
   pnpm --silent --filter deployer deliver --order <订单号> \
     --identity-metadata --app-domain app.example.com
   ```

   `tenantSlug` 由订单号的 SHA-256 前 40 位十六进制字符加 `byoc-` 派生，`clientId` 后缀为 `-web`。把输出中的 `issuer`、`clientId` 和 `audience` 放入签名清单的 `oidc`，Web 构建使用同样的配置。
2. 在交付服务的受限目录内准备 `0600` 的管理员输入文件。由受控订单资料生成如下 JSON，`slug` 是首个**工作区**的 slug。

   ```json
   {"orderId":"<订单号>","administrator":{"email":"admin@example.com","name":"客户管理员","slug":"example-office"}}
   ```

3. 对于[常驻交付服务](self-host-delivery-service.md)，将此文件放在状态目录的 `inputs/<订单号>/administrator.json`。服务在部署阶段验证签名发布清单和主机预检后自动开通 IdP，并用当前订单租约在每次写入前复核付款和退款状态。未配置 `DEPLOYER_MA_HONO_TOKEN_FILE` 时，该目录继续使用既有的 `identity.json`。

   使用 SSH 交付 CLI 时，按部署器说明准备 SSH 授权，在同一个 `--state-dir` 中安装。

   ```bash
   pnpm --filter deployer deliver --order <订单号> --host app.example.com \
     --install --plan /path/to/plan.json --release-key /path/to/release-public.pem \
     --administrator-file /path/to/administrator.json
   ```

   部署器验证签名发布清单和主机预检，随后领取订单控制面的开通或部署租约，有计划域名时须与签名清单一致。每次写 ma_hono 前续约，复核付款和退款状态。成功后按租户、客户端、管理员三个检查点推进。分配的客户端使用 Authorization Code + PKCE，应用服务器通过 `client_secret_basic` 兑换授权码。IdP 配置下方列出的全部 claims，只启用密码登录，关闭注册。
4. 安装通过健康检查后，报告给出订单目录中 `activation-link` 的引用。核对有效期后经受控渠道交给客户。ma_hono 的激活链接默认 24 小时内可使用一次。不要记录链接正文。

## 重试与停用预览

- 在同一个私有订单目录（`0700`）重跑相同命令。部署器在首次调用 IdP 之前持久化 `ma-hono-identity.json`（`0600`）。检查点保存已确认的步骤。若远端写入已完成但响应丢失，同一请求可安全重放，继续使用原 client secret、hook secret 和激活 token。进程退出后，原租约到期才可重新领取。
- 文件丢失时先恢复同单原始交接文件与检查点。已有客户端的配置或凭据不匹配时，交付流程报冲突，交由运营核对。若管理员邀请在恢复前已过期或被消费，由人类管理员核对 subject 和用户状态。对待激活用户使用既有的补发接口，必要时按下面的存量交接格式提供同一客户端、原密钥和补发的链接。
- 退款或放弃交付时可核对停用对象。预览只查租户状态，输出可直接用于人工确认。

  ```bash
  pnpm --silent --filter deployer deliver --order <订单号> --idp-disable-dry-run --format json
  ```

  `would-disable` 表示查到本单有效租户。获运营确认后由 ma_hono 平台管理员核对输出的租户 ID 和 issuer，再通过现有 `PATCH /admin/tenants/:tenantId` 提交 `{"status":"disabled"}`。停用阻止后续 OIDC 签发，已签发且由应用或数据库离线验证的 token 仍受其有效期约束。保留租户、用户和订单资料供核验。

## 存量订单的人工预建与交接

适用于已经人工预建 IdP 的订单，以及经运营核准的故障恢复。部署器用原租户的管理员 subject 初始化首个工作区。每单使用自己的租户、客户端和密钥。

开始前确认订单号、客户应用域名（下文用 `app.example.com`）、IdP 租户 slug、首个工作区 slug，以及管理员的邮箱和显示名。租户 slug 与工作区 slug 是不同的配置项。以下域名、文件名及尖括号内的值均为示例或占位符。

### 1. 在 ma_hono 创建租户与客户端

1. 用平台管理员账号登录 ma_hono 管理台。在 **TENANTS → NEW TENANT** 填写 **SLUG** 和 **DISPLAY NAME**，点击 **CREATE TENANT**。记录租户 ID（用于管理 API）和该租户的 issuer（通常为 `https://<IdP OIDC 主机>/t/<租户 slug>`）。不要用管理台地址代替 issuer；以租户记录和该 issuer 的发现文档为准。
2. 打开本租户的 **CLIENTS → NEW CLIENT**，填写 **CLIENT NAME**，按下表设置后点击 **CREATE CLIENT**。Web 使用 Authorization Code + PKCE，同一个 confidential client 由客户应用的 server 通过 `/api/auth/token` 与 IdP 兑换授权码。浏览器只使用 client ID，不接触 client secret。

   | 管理台字段 | 设置 |
   | --- | --- |
   | **CLIENT PROFILE** / **APPLICATION TYPE** | 均为 `web` |
   | **TOKEN ENDPOINT AUTH METHOD** | `client_secret_basic` |
   | **REDIRECT URIS** | 精确填写 `https://app.example.com/auth/callback`，不用通配或正则 |
   | **ACCESS TOKEN AUDIENCE** | `https://app.example.com`（无路径、无尾斜杠） |
   | **CLAIM HOOK CALLBACK** | `https://app.example.com/api/internal/idp/default-scope` |
   | **auth header name** / **auth header value** | `authorization` / `Bearer <hook secret>` |

   Hook secret 独立随机生成，例如从 36 字节安全随机数据做无填充 Base64URL 编码。交接的原始值须为 32–256 个字母、数字、下划线或连字符，**不含** `Bearer ` 前缀。只在 ma_hono 请求头值中加前缀；部署器会将原始值配置为应用的 `IDP_HOOK_SECRET`。ma_hono 签发 token 时向 hook 发 GET，附带 `subject` 及已有的 `email` 查询参数。
3. 在创建后的 **CLIENT SECRET** 对话框记录 **client ID**，把 **client secret** 立即存入受限凭证库；界面不会再次显示该值。
4. 用有 `client.write` 权限的 ma_hono 管理凭据在 OIDC 主机调用 `PATCH /admin/tenants/<tenantId>/clients/<clientId>`（`Authorization: Bearer <管理凭据>`，`Content-Type: application/json`），提交下面的完整 **access token** 映射。该数组会整体替换旧映射，省略的客户端字段（如 hook）保持不变。当前管理台的 **CUSTOM ACCESS TOKEN CLAIMS** 保存 fixed claim 时不提交 `value_type`，不能把 `RL` 保存为 JSON 数组；设置完毕后不要再用客户端 **EDIT** 覆盖这组映射。

   ```json
   {
     "access_token_custom_claims": [
       {"claim_name": "ns", "source_type": "fixed", "fixed_value": "main"},
       {"claim_name": "db", "source_type": "hook", "hook_field": "db"},
       {"claim_name": "ac", "source_type": "hook", "hook_field": "ac"},
       {"claim_name": "can_create_workspace", "source_type": "hook", "hook_field": "can_create_workspace"},
       {"claim_name": "RL", "source_type": "fixed", "fixed_value": "[\"Owner\"]", "value_type": "json"},
       {"claim_name": "email", "source_type": "user_field", "user_field": "email"}
     ]
   }
   ```

   用同一路径的 GET 核对上述映射（尤其是 `RL` 的 `value_type: json`）及回调、audience、hook URL；hook 请求头值不会回显。`db`、`ac` 和布尔型 `can_create_workspace` 由应用 hook 决定，不要写成固定值。
5. 在客户端列表点 **AUTH**。仅打开 **Password** 的 **ENABLED**，关闭其 **ALLOW REG.**；关闭 **Magic Link、Passkey、Google、Apple、Facebook、WeChat** 的 **ENABLED**，将其它可见的 **ALLOW REG.** 也置为关闭，点击 **SAVE**。

### 2. 预建首个管理员并取得激活链接

1. 在 issuer 同源的 OIDC 主机上调用本租户 **USERS → PROVISION USER** 对应的管理 API：`POST /admin/tenants/<tenantId>/users`。使用有 `user.provision` 或 `user.write` 权限的管理凭据（Bearer），以 JSON 提交 `{"email":"admin@example.com","display_name":"客户管理员"}`；`username` 可选，默认创建真人用户。应返回 HTTP 201。当前管理台表单提交后不显示响应中的链接，所以首次开通建议直接走 API，在受限环境从响应提取 `user.id` 与 `activation_url`，不要将整个响应写进日志，也不要同时在页面上再建一次。若已在页面建好，使用已有用户 ID，按下一步补发。
2. `user.id` 是交付用的 `subject`，不是邮件地址或平台管理员 ID。`activation_url` 必须与 issuer 同源，路径为 `/activate-account`，含 `token` 查询参数。链接一次性使用，ma_hono 默认有效期 24 小时。若仍为待激活状态但链接已丢失或过期，用相同权限调用 `POST /admin/tenants/<tenantId>/users/<userId>/reissue-activation` 取得新的 `activation_url`，不要创建第二个用户。
3. 保存邮箱、显示名、subject 和本单的**首个工作区 slug**。应用的首个管理员权限由部署 bootstrap 根据这些资料建立；这一步不授予其 ma_hono 平台管理权限。部署成功后才通过受控渠道将链接交给该管理员设密码并登录。

### 3. 每单 GitHub Environment 清单

在仓库 **Settings → Environments** 为每个订单创建 `self-host-<订单号>`，作为本单 IdP 配置和管理员交付资料的存放位置。按下表区分 **Environment variables** 和 **Environment secrets**，不用仓库级配置代替；secret 不得放入前端 `VITE_*`。

现阶段部署器在运营机上运行，继续读取本地受限交接文件，不从 GitHub 读取 secret，也不通过 workflow 注入。等 issue 04 云模块需要在 CI 中执行部署时，再接入 workflow 注入。

| 类型 | 名称 | 内容 |
| --- | --- | --- |
| Variable | `SELF_HOST_IDP_ISSUER` | 租户 issuer，例如 `https://idp.example.com/t/customer-a` |
| Variable | `SELF_HOST_IDP_CLIENT_ID` | 本租户客户端的 client ID |
| Variable | `SELF_HOST_IDP_AUDIENCE` | `https://app.example.com` |
| Secret | `SELF_HOST_IDP_CLIENT_SECRET` | 创建客户端时保存的 client secret |
| Secret | `SELF_HOST_IDP_HOOK_SECRET` | 与 hook 请求头匹配的原始 hook secret，不含前缀 |
| Secret | `SELF_HOST_ADMIN_ACTIVATION_URL` | 完整的、尚未使用的激活链接 |
| Secret | `SELF_HOST_ADMIN_IDENTITY` | JSON 对象，例如 `{"subject":"<user.id>","email":"admin@example.com","name":"客户管理员","slug":"customer-a"}` |

`SELF_HOST_IDP_ISSUER`、`SELF_HOST_IDP_CLIENT_ID`、`SELF_HOST_IDP_AUDIENCE` 对应签名发布清单的 `oidc.issuer`、`oidc.clientId`、`oidc.audience`，须与 Web 构建使用的 OIDC 配置一致。交接文件不重复保存 client ID 或 audience。GitHub secret 写入后不可读回；本地生成文件时须从获准使用的凭证库取得原值。

### 4. 生成部署器交接文件并验收

1. 在运行部署器的运营机上，用部署器的同一账号，在仅本人可访问的订单目录（`0700`）内执行。由受控凭证库向该进程环境注入上表所需字段，避免命令行参数、shell 历史、调试输出和 CI 日志出现 secret；不使用 `set -x`。把示例订单号替换为实际订单号。以下命令新建 `identity.json`（`0600`，拒绝覆盖），不打印内容：

   ```bash
   bun - ORD-001 <<'JS'
   import { writeFileSync } from "node:fs";

   const orderId = process.argv[2];
   const need = (key) => {
     const value = process.env[key];
     if (!value) throw new Error(`缺少 ${key}`);
     return value;
   };
   let administrator;
   try {
     administrator = JSON.parse(need("SELF_HOST_ADMIN_IDENTITY"));
   } catch {
     throw new Error("SELF_HOST_ADMIN_IDENTITY 缺失或不是合法 JSON");
   }
   const record = {
     orderId,
     issuer: need("SELF_HOST_IDP_ISSUER"),
     handoff: {
       administrator,
       clientSecret: need("SELF_HOST_IDP_CLIENT_SECRET"),
       activationUrl: need("SELF_HOST_ADMIN_ACTIVATION_URL"),
       hookSecret: need("SELF_HOST_IDP_HOOK_SECRET"),
     },
   };
   writeFileSync("identity.json", JSON.stringify(record), { mode: 0o600, flag: "wx" });
   JS
   ```

2. 按[部署器说明](../../deployer/README.md)完成 SSH 授权和预检。在仓库根目录运行安装命令；替换计划文件、签名公钥及交接文件路径。交接文件必须是当前用户所有的普通文件，`orderId` 必须与 `--order` 一致，`issuer` 必须与签名发布清单逐字一致。

   ```bash
   pnpm --filter deployer deliver --order ORD-001 --host app.example.com \
     --install --plan /path/to/plan.json --release-key /path/to/release-public.pem \
     --identity /path/to/identity.json
   ```

3. 安装会为该 subject 建好首个工作区，并核验默认 scope hook 返回有效的 `db=ws_…`、`ac=admin`、`can_create_workspace=false`。部署器报告只给出本地订单目录中 `activation-link` 的路径；链接本身在该受限文件里。通过受控渠道交付，验证管理员设密码后可登录、进入 `/w/<工作区 slug>` 并看到数据库已连接。重跑不会覆盖已经存在的 `activation-link`；若重发过激活链接，应从受限凭证库交付新链接，不要误用旧引用。交付完成且不再需要重跑时，清理本地交接文件和激活链接副本，并从按单 Environment 移除已消费的激活链接。

### 5. 故障定位

| 症状 | 核查与修复 |
| --- | --- |
| OIDC 登录后工作区数据库认证失败；access token 缺 `ns` | SurrealDB 无法按 `ns/db/ac` 定位数据库级 access，会落到 root access 查找并拒绝（这里的 `admin` / `participant` 定义在工作区数据库，不在 root）。恢复固定字符串 `ns: "main"` 并重新登录取得新 token；不要新增 root access。 |
| 首次在目标数据库创建 `user` 时认证失败；access token 缺 `email` | 工作区 access 的 `AUTHENTICATE` 在 subject 没有对应记录时以 `$token.email` 创建 `user`，而 `user.email` 必须是字符串。已由 bootstrap 写入的首个管理员记录可绕过创建分支，所以仅凭首个管理员登录成功不能证明 `email` 映射正确。核对 IdP 用户邮箱及 access token 的 `user_field: email`，修正后重新登录；只在 ID token 中看到邮箱不够。 |
| Access token 缺 `db` / `ac` / `can_create_workspace` | 核对 ma_hono 能通过 HTTPS 访问客户应用的 hook，且请求头与应用配置的密钥一致，再检查该 subject 的工作区成员关系及 hook 返回。ma_hono 在 hook 请求失败时不会填入这组动态 claim。 |

仅在受控环境查看 token 的字段或类型；不要把完整 token、激活链接、管理凭据或任何 secret 放入日志、截图、工单或仓库。

实现参考：[部署器交接文件校验](../../deployer/src/identity.ts)、[隔离环境验收脚本（不可用于生产开通）](../../deployer/acceptance/provision-ma-hono.ts)、[应用默认 scope hook](../../server/src/routes/internal-idp.ts)、[工作区 access 定义](../../shared/sql/workspace-template/061-member-identity-guard.surql)及 [OIDC 权限分流](../oidc.md#权限分流不变量)。
