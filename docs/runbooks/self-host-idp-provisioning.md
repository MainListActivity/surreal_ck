# 自部署客户 IdP 预建与交付

适用于使用 SSH 部署器交付自部署版的订单。由运营负责人在 ma_hono 为每个客户预建独立租户、OIDC 客户端和首个真人管理员；部署器用该用户的 subject 初始化首个工作区。不要复用托管版 `ck` 租户或其它订单的客户端、密钥。

开始前确认订单号、客户应用域名（下文用 `app.example.com`）、IdP 租户 slug、首个工作区 slug，以及管理员的邮箱和显示名。租户 slug 与工作区 slug 是不同的配置项。以下域名、文件名及尖括号内的值均为示例或占位符。

## 1. 在 ma_hono 创建租户与客户端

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

## 2. 预建首个管理员并取得激活链接

1. 在 issuer 同源的 OIDC 主机上调用本租户 **USERS → PROVISION USER** 对应的管理 API：`POST /admin/tenants/<tenantId>/users`。使用有 `user.provision` 或 `user.write` 权限的管理凭据（Bearer），以 JSON 提交 `{"email":"admin@example.com","display_name":"客户管理员"}`；`username` 可选，默认创建真人用户。应返回 HTTP 201。当前管理台表单提交后不显示响应中的链接，所以首次开通建议直接走 API，在受限环境从响应提取 `user.id` 与 `activation_url`，不要将整个响应写进日志，也不要同时在页面上再建一次。若已在页面建好，使用已有用户 ID，按下一步补发。
2. `user.id` 是交付用的 `subject`，不是邮件地址或平台管理员 ID。`activation_url` 必须与 issuer 同源，路径为 `/activate-account`，含 `token` 查询参数。链接一次性使用，ma_hono 默认有效期 24 小时。若仍为待激活状态但链接已丢失或过期，用相同权限调用 `POST /admin/tenants/<tenantId>/users/<userId>/reissue-activation` 取得新的 `activation_url`，不要创建第二个用户。
3. 保存邮箱、显示名、subject 和本单的**首个工作区 slug**。应用的首个管理员权限由部署 bootstrap 根据这些资料建立；这一步不授予其 ma_hono 平台管理权限。部署成功后才通过受控渠道将链接交给该管理员设密码并登录。

## 3. 每单 GitHub Environment 清单

建议按 [#423 的交付约定](https://github.com/MainListActivity/surreal_ck/pull/423) 在仓库 **Settings → Environments** 创建 `self-host-<订单号>`。按下表区分 **Environment variables** 和 **Environment secrets**，按单存放，不用仓库级配置代替；secret 不得放入前端 `VITE_*`。逐单 Environment 的运营启用及 workflow 直接注入仍待确认；目前仓库没有读取这些字段的自部署 workflow，部署器也不会从 GitHub 读取 secret。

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

## 4. 生成部署器交接文件并验收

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

## 5. 故障定位

| 症状 | 核查与修复 |
| --- | --- |
| OIDC 登录后工作区数据库认证失败；access token 缺 `ns` | SurrealDB 无法按 `ns/db/ac` 定位数据库级 access，会落到 root access 查找并拒绝（这里的 `admin` / `participant` 定义在工作区数据库，不在 root）。恢复固定字符串 `ns: "main"` 并重新登录取得新 token；不要新增 root access。 |
| 首次在目标数据库创建 `user` 时认证失败；access token 缺 `email` | 工作区 access 的 `AUTHENTICATE` 在 subject 没有对应记录时以 `$token.email` 创建 `user`，而 `user.email` 必须是字符串。已由 bootstrap 写入的首个管理员记录可绕过创建分支，所以仅凭首个管理员登录成功不能证明 `email` 映射正确。核对 IdP 用户邮箱及 access token 的 `user_field: email`，修正后重新登录；只在 ID token 中看到邮箱不够。 |
| Access token 缺 `db` / `ac` / `can_create_workspace` | 核对 ma_hono 能通过 HTTPS 访问客户应用的 hook，且请求头与应用配置的密钥一致，再检查该 subject 的工作区成员关系及 hook 返回。ma_hono 在 hook 请求失败时不会填入这组动态 claim。 |

仅在受控环境查看 token 的字段或类型；不要把完整 token、激活链接、管理凭据或任何 secret 放入日志、截图、工单或仓库。

实现参考：[部署器交接文件校验](../../deployer/src/identity.ts)、[隔离环境验收脚本（不可用于生产开通）](../../deployer/acceptance/provision-ma-hono.ts)、[应用默认 scope hook](../../server/src/routes/internal-idp.ts)、[工作区 access 定义](../../shared/sql/workspace-template/061-member-identity-guard.surql)及 [OIDC 权限分流](../oidc.md#权限分流不变量)。
