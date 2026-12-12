# 生产静默续期真实时间验收

真实浏览器 + 专用合成账号 + 真实票据生命周期的生产验收包。它不改应用代码，只从网络、导航、WSS 与 DOM 外部观察取证；不进 CI 白名单，手动/专项触发。

## 当前被测链路（#793 之后）

静默续期不是「拿到 IdP 候选票就落地」。完整链必须是：

1. `/api/session/renewal-config` 返回 `enabled=true`；
2. 隐藏 iframe 以 `prompt=none` 走 IdP authorize；
3. `/api/auth/token` 授权码换票成功；
4. `/api/session/renew-scope` 把候选票按**当前工作区**重签成功；
5. 当前 WSS 用重签票 authenticate 成功；
6. 会话原地更新，不整页跳转、不断主数据 WSS。

`renewal-config` 默认关闭，由 root 所有的空文件 `/etc/surreal-ck/silent-renew.enabled` 显式放开。生产验证窗口内必须：

```bash
# 验证开始前任一步骤：建立空文件，root:root，0640 或更严，size=0
sudo install -o root -g root -m 0640 /dev/null /etc/surreal-ck/silent-renew.enabled
curl -fsS https://l.maplayer.top/api/session/renewal-config   # 必须 {"enabled":true}

# 验证结束后立即恢复关闭，并把开关状态原文写进报告
sudo rm -f /etc/surreal-ck/silent-renew.enabled
curl -fsS https://l.maplayer.top/api/session/renewal-config   # 必须 {"enabled":false}
```

开关关闭时三个 spec 都必须失败得响亮；不得把「未启用所以没续期」当作通过或跳过。

## 前置清单

1. ma_hono prompt=none/frame-ancestors/失败即拒链路已部署。
2. surreal_ck #774 与 #793 已部署。
3. 生产客户端 redirect_uris 已登记 `https://l.maplayer.top/silent-callback.html`。
4. 网页密码登录 access token TTL 适合浸泡观察（设计口径 3600 秒；spec 以登录后真实 `oidc.exp` 为准，不硬编码）。
5. 专用 test-kit 合成账号已激活，账号/密码只经环境变量传入。

凭据不进仓库、日志、trace 或截图：

```sh
export QA_LOGIN_EMAIL='<专用测试账号邮箱>'
export QA_LOGIN_PASSWORD='<激活时设定>'
export QA_WORKSPACE_SLUG='<该账号拥有的工作区 slug>'
```

## 运行

生产开窗验收使用 manual-only workflow `.github/workflows/prod-renewal.yml`（`confirm_production=true`，只允许 main）：

- `soak-accelerated`：正例加速浸泡；
- `failure-modes`：IdP 会话失效 / 第三方 cookie 被拦；
- `disabled-negative`：关窗后负例。

workflow 使用仓库 QA secret/var，日志和 artifact 走同一套凭证清洗与零上传闸口。手工本地调试才在 `web/` 下执行（Playwright Chromium 已装）：

```sh
# 1) 授权窗口正例（约 10-20 分钟）：只改浏览器到期秒提前触发同一真实链路；
#    iframe/换票/重签/WSS authenticate 全是生产真实行为
QA_ACCEL_SOAK=1 node_modules/.bin/playwright test --config e2e/prod-renewal/playwright.config.ts items/renewal-soak

# 1b) 自然时间 happy path（约 70-80 分钟；只在不限时专项窗口使用）
node_modules/.bin/playwright test --config e2e/prod-renewal/playwright.config.ts items/renewal-soak

# 2) 两种失败形态（加速模式，各约 15 分钟）：IdP 会话失效 / 第三方 cookie 被拦
node_modules/.bin/playwright test --config e2e/prod-renewal/playwright.config.ts items/renewal-failure-modes

# 3) 关窗负例（约 3-5 分钟）：开关已删除、renewal-config=false 后运行；
#    断言无 prompt=none / renew-scope，过期后正常回登录页
QA_ACCEL_DISABLED_SECONDS=120 node_modules/.bin/playwright test --config e2e/prod-renewal/playwright.config.ts items/renewal-disabled-negative

# 4) 停用拒绝授权窗口模式（约 8-12 分钟）：使用专用一次性账号；
#    日志出现「加速模式已就绪」后立即用 test-kit purge/受控禁用该主体
QA_ACCEL_REJECT=1 QA_LOGIN_EMAIL='<renew2 邮箱>' QA_LOGIN_PASSWORD='<...>' QA_WORKSPACE_SLUG='<renew2 工作区>' \
node_modules/.bin/playwright test --config e2e/prod-renewal/playwright.config.ts items/renewal-rejection

# 4b) 自然时间停用拒绝：开跑后由受控操作在 T+20~50min 内停用/清理该主体
QA_LOGIN_EMAIL='<renew2 邮箱>' QA_LOGIN_PASSWORD='<...>' QA_WORKSPACE_SLUG='<renew2 工作区>' \
node_modules/.bin/playwright test --config e2e/prod-renewal/playwright.config.ts items/renewal-rejection
```

## 断言口径

**happy path（加速正例额外断言票据已轮换、到期点已推进；不打印票据本体）**：
- 至少一次 `prompt=none` iframe authorize；
- `/api/auth/token` 200 至少一次；
- `/api/session/renew-scope` 200 至少一次；
- 全程无整页跳转登录/IdP；
- 主数据 WSS 零断连且到期后仍有帧流动；
- 未保存草稿跨到期原样保留。

**停用拒绝**：
- 静默回调必须带 `error=login_required`，不是停在交互登录页 HTML；
- 应用保全后跳转登录，不卡死、不循环。

**失败形态**：
- IdP 会话失效、第三方 cookie 被拦两种，均回 `login_required` 并跳转登录；
- 截图与结构化时间线存档。

**关窗负例**：
- `renewal-config` 必须为 `enabled=false`；
- 加速到期后不得出现 `prompt=none` authorize 或 `/api/session/renew-scope`；
- 到期后回正常登录链路，登录页/IdP 页面完整渲染，不白屏。

## 证据产物

`web/test-results/prod-renewal/`：
- `*-events.json`：WSS 开合、导航、authorize/换票/重签事件时间线；
- `*-samples.jsonl`：采样（URL、到期倒计时、WSS 状态、编辑器完整性）；
- `*.png`：关键节点截图。截图前必须按巡检同套口径打码账号；凭证永不写入事件文件。

## 已知限制

- 会议腿是 best-effort：会议入口/入会失败不阻断 soak 主线，证据降级标注 `degraded`。
- LIVE 不漏的直接证据是 WSS 零断连 + 帧持续流动；逐行业务 LIVE 推送未自动化。
- 失败形态用加速模式（改写 `oidc.exp` 的秒值），只提前触发应用续期路径；authorize/拒绝/跳转都是真实生产行为。
- 停用拒绝需要专用一次性账号和受控停用/清理动作；不得对真实用户或巡检主账号执行。
