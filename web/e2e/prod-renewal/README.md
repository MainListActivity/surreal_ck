# 生产静默续期真实时间验收（#774 上线后）

真实浏览器 + 合成账号 + 真实票据自然到期的生产验收包。不改应用代码，纯外部观察取证。

## 前置清单（缺一不可）

1. ma_hono #52 已合并部署（prompt=none、frame-ancestors、三处失败即拒、停发名单）。
2. surreal_ck #774 已合并部署（iframe 静默续期链）。
3. 生产客户端 redirect_uris 已登记 `https://l.maplayer.top/silent-callback.html`（老板已做）。
4. wrangler vars 有 `FRAME_ANCESTORS=https://l.maplayer.top`（随 #52）。
5. **老板把网页密码登录 TTL 从 43200 改成 3600**——改完立即可跑。
6. 合成账号就绪（见下）。

## 合成账号

专用测试主体（test-kit 内部邮箱，30 天到期、自动化每周续期）：

- happy path / 失败形态：`qa-cce-renew1@qa.maplayer.top`（workspace `cce-renew1`）
- 停用拒绝：`qa-cce-renew2@qa.maplayer.top`（workspace `cce-renew2`，用完即停用/清理）

凭据只放运行环境变量，不进仓库/截图/日志：

```sh
export QA_LOGIN_EMAIL='qa-cce-renew1@qa.maplayer.top'
export QA_LOGIN_PASSWORD='<激活时设定>'
export QA_WORKSPACE_SLUG='cce-renew1'
```

## 运行

全部在 `web/` 下执行，Playwright Chromium 已装：

```sh
# 1) happy path：表格未保存编辑 + 会议，跨真实到期（约 70-80 分钟）
node_modules/.bin/playwright test --config e2e/prod-renewal/playwright.config.ts items/renewal-soak

# 2) 停用拒绝：换 renew2 凭据；开跑后在 T+20~50min 之间请老板在 IdP 停用该账号
QA_LOGIN_EMAIL='qa-cce-renew2@qa.maplayer.top' QA_LOGIN_PASSWORD='<...>' QA_WORKSPACE_SLUG='cce-renew2' \
node_modules/.bin/playwright test --config e2e/prod-renewal/playwright.config.ts items/renewal-rejection

# 3) 两种失败形态（加速模式，各约 15 分钟）：IdP 会话失效 / 第三方 cookie 被拦
node_modules/.bin/playwright test --config e2e/prod-renewal/playwright.config.ts items/renewal-failure-modes
```

## 断言口径

**happy path**（renewal-soak）：
- 至少一次 iframe 静默授权（prompt=none）+ 换票 200
- 全程无整页跳转登录/IdP
- 主数据 WSS（data.maplayer.top）零断连（原位重签）
- 未保存草稿跨到期原样保留
- 到期后 WSS 仍有帧流动

**停用拒绝**（renewal-rejection，dot 口径）：
- 静默回调必须带 `error=login_required`——不是停在交互登录页 HTML
- 确诊后应用跳转登录（保全后跳是对的），不卡死、不循环

**失败形态**（renewal-failure-modes）：
- IdP 会话失效、第三方 cookie 被拦两种，均回 login_required 并跳转登录
- 截图存档（含跳转前/后页面形态）

## 证据产物

`web/test-results/prod-renewal/`：
- `*-events.json`——WSS 开合、导航、续期网络事件全量时间线
- `*-samples.jsonl`——每分钟采样（URL/到期倒计时/WSS 状态/编辑器完整性）
- `*.png`——关键节点截图（已打码处理同巡检先例）

## 已知限制（如实登记）

- 会议腿是 best-effort：选择器按源码 testid 写就，首次生产运行可能需要按实际 UI 微调；
  会议腿失败不阻断 soak 主线，证据降级如实标注 `degraded`。
- LIVE 不漏的直接证据 = WSS 零断连 + 帧持续流动；行级 LIVE 推送的端到端逐条核对未自动化。
- 失败形态用加速模式（改写 sessionStorage 到期点）——票据本身不改，失败路径完全真实，
  但「加速」不是自然时间；happy path 与停用拒绝不用加速，全程真实时间。
- 停用步骤需老板在 IdP 管理端执行（test-kit 无独立 disable 操作，purge 会连带删库造成混淆）。
