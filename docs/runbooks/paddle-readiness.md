# Paddle 正式收款就绪检查

先检查 sandbox，再用正式切换配置检查 production。命令只读取目标 Paddle 环境、OIDC discovery 和目标 SurrealDB 的 `_system`；不会创建客户、门户会话或通知，不会修改价格映射、试发 webhook 或跳转到任何门户链接。

在可信运维环境中载入目标环境的 `PADDLE_API_KEY`、`PADDLE_WEBHOOK_SECRET`、`OIDC_ISSUER`、`SURREAL_URL`、`SURREAL_ROOT_USER`、`SURREAL_ROOT_PASS` 和 `SURREAL_NS`（默认 `main`）。同时载入目标营销站构建使用的 `PUBLIC_PADDLE_PRICE_MAP`（`plan_code → pri_ ID` 的 JSON 对象），不要用其他环境的副本。另设 `PADDLE_WEBHOOK_URL` 为该环境运维确认的**完整公网 URL**，例如正式环境的 `https://l.maplayer.top/api/billing/paddle/webhook`。两项 Paddle 密钥仅报告是否已配置，不输出值；不要把密钥放进命令行或检查报告。

```bash
pnpm --dir server --silent exec bun scripts/billing/paddle-readiness.ts --environment sandbox
pnpm --dir server --silent exec bun scripts/billing/paddle-readiness.ts --environment production > paddle-readiness.json
```

JSON 写入 stdout，人类可读摘要写入 stderr。退出码 `1` 表示检查失败或仍有项目要人工确认。工具不接受人工确认凭证，因此即使自动检查全部通过，退出码仍为 `1`；在切换清单单独登记人工验证结果。不要用退出码替代审批，也不要忽略 JSON 里的 `fail`。

## 自动核验

- 以 `PUBLIC_PADDLE_PRICE_MAP` 的实际部署 ID 为准，逐项与目标 Paddle 环境的有效价格和 `_system.paddle_hosted_product_price` 核对，要求价格编码一致、引用修订存在且已发布。每个部署条目都检查，非托管条目没有映射也会报缺口；工具不会自行创建映射。另用代码目录校验 Team / Business 月付、年付和 CNY 一次性年付均已覆盖，并用正式绑定规则验证全部有效托管价格的档位和 `max_v4` 模板。旧价续费另外按[商用套餐手册](paddle-hosted-product-plans.md#上线前配置)核对。
- 用 `GET /customers`、`GET /prices`、`GET /subscriptions` 核对读权限，使用 `GET /notification-settings` 检查通知目标和事件。通知目标需要 `notification_setting.read`；必须唯一启用、地址完全一致且能接收平台事件，simulation-only 不能通过。
- 订阅只读响应如包含受权限保护的管理链接，即有 `customer_portal_session.write` 的正面证据；不打开、不输出链接。没有链接（例如没有可管理的订阅）不等于密钥缺权，转为人工确认。参见 [Paddle API 权限](https://developer.paddle.com/api-reference/about/permissions)及[通知设置](https://developer.paddle.com/api-reference/notification-settings/list-notification-settings)。

## 需人工确认

1. **Paddle API key**：在目标环境的 Paddle Dashboard → Developer tools → Authentication，找到注入服务端的同一把 key，确认 `customer.write`；如果工具没能证明门户权限，也确认 `customer_portal_session.write`。不要发送创建客户或门户会话的 POST 试探权限。
2. **Web access token**：discovery 只证明 issuer 可读，以及 IdP 是否声明支持 `email_verified`；不能证明实际 Web access token 包含该声明。使用目标 `VITE_OIDC_CLIENT_ID` 和已验证邮箱的测试账号重新登录；在可信本地环境离线解码新签发的 **access token**（不是 ID token），检查 `email` 和布尔值 `email_verified: true`。不要把 token 发给在线解码器或复制到检查记录。缺项时由 ma_hono 管理员为该客户端配置 access token 自定义声明，重新登录复验。参见 [OIDC Discovery 规范](https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderMetadata)。

自动检查不能证明 webhook 签名密钥正确或真实投递成功；保留[正式切换清单](../../.scratch/pricing/PADDLE-LIVE-CUTOVER.md)中的独立验收。
