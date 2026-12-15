Status: done
> 票据对账（2026-12-15）：工程实现全部在 main——双层限流与 Turnstile 校验（#323）、官网真人回执（#338）、门户/名册修复（#348、#365）、隔离 CI 浏览器回归（#480）并接入 Quality gate 必过。唯一未勾框 P04.1 已于 2026-12-15 由真实生产浏览器回执闭环：真实 Turnstile、专属链接、姓名/识别码、草稿、附件、正式提交、管理侧补正、再次提交、逐次库内核对、token 撤销与 test-kit purge 均完成；应用层合成数据随 workspace purge 清除，R2 附件字节无产品删除路径，作为独立对象存储残留风险另行列明。


# 04 · 外部公开入口防滥用（Turnstile + 双层限流）

**目标**：为所有面向未登录外部人员的公开入口（外部协作者门户、外部会议访客/名册核验入口、官网试用申请表单）补齐 Cloudflare Turnstile 服务端核验与边缘/源站双层限流，防止凭证爆破、垃圾提交与恶意占满配额。

## 范围

1. **统一服务端 Turnstile 校验中间件**：在 Bun origin 封装可复用的 Turnstile Siteverify 校验模块（显式超时、校验 hostname 与 action、支持测试环境显式注入夹具、生产缺 secret 时 fail-closed）。
2. **覆盖全部外部入口**：
   - 外部协作者门户打开/核验与高频提交入口；
   - 外部会议访客与名册主体核验入口（联动 `meeting-and-collaboration` `06`、`08`）；
   - 官网试用申请提交入口（联动 `03`）。
3. **双层限流与统一错误契约**：Cloudflare Edge 与 Bun origin 协同按 IP + 目标资源键限流，超限返回明确 `429` 与 `Retry-After`；确保令牌枚举场景仍保持统一报错文案，不因限流或验证顺序差异泄漏令牌存在性。

## 非目标

- 不对已登录工作区内部成员的正常 OIDC 会话操作弹人机校验。

## 独立验收标准

- [x] 缺少、伪造、过期或跨 action/hostname 的 Turnstile 令牌在服务端一律被拒绝，测试覆盖完整正反例。
- [x] 生产配置未注入 Turnstile secret 时拒绝按“绕过校验”放行（fail-closed 单测覆盖）。
- [x] 高频请求触发限流返回 `429` 且不消耗业务表配额或生成垃圾记录；无效令牌与错访问码响应形态保持不可区分。
- [x] 生产试用页渲染 Turnstile。试用 API 拒绝缺失及伪造令牌与非法 Origin，门户开会话接口拒绝缺失令牌。
- [x] 〔P04.1〕前端外部门户与表单完成真实浏览器端到端核验（官网试用表单已于 2026-11-28T06:38:43Z 由真人浏览器通过生产 Turnstile 完成提交、落库隔离校验与清理，回执 `7db09d49a4a7f226cbb1925b0daf1049cc4e553bb648ca7ef7705f73ecf24a07`；债权人外部门户已于 2026-12-15 完成生产浏览器回执，见下方「2026-12-15 P04.1 生产回执」）。
- [x] 债权人门户隔离 Playwright 回归已接入必过的 Quality gate，保留截图与 trace。
- [x] 外部名册核验客户端策略定稿：2026-11-28 UTC 老板确认首期试点外部名册核验统一走 Web 浏览器端（`web/src/lib/meeting/roster.ts` 已支持 Turnstile），旧版 Rust 原生名册客户端不再承担首期外部名册核验，后续原生衔接移交主线 1 M-08。

**依赖**：无。Cloudflare Turnstile 生产配置已部署。

**验证方式**：服务端单元/集成测试 + Cloudflare/origin 实测限流与 Turnstile 正反例。

## 债权人门户浏览器回归

安装 Playwright 的 Chromium 后，用公司 fork 运行隔离用例。

```bash
pnpm --filter @surreal-ck/web exec playwright install --only-shell chromium
SURREAL_BINARY=/path/to/company-fork/surreal pnpm --filter @surreal-ck/web test:claims-portal-browser
```

- 走专属链接、姓名和唯一识别码、保存草稿、附件、正式提交、补正及再次提交。逐次核对 fork 中的申报、进度、附件和补正记录，重复发送同一请求后记录完全一致。
- 源站真实限流返回 `429`、`Retry-After` 和双语提示。过期覆盖 8 小时会话，关闭链接覆盖 `exhausted` 和管理人作废。截图及 trace 位于 `web/test-results/claims-portal/`，CI artifact 保留 14 天。
- 夹具使用官方公开测试 sitekey 和 secret，为每次验证提供独立回执，并补齐本地 hostname 与 action。剩余生产验收为 P-06 的真实 Widget、边缘限流和门户浏览器回执。 [Cloudflare 测试回执说明](https://developers.cloudflare.com/turnstile/troubleshooting/testing/#dummy-token-behavior)

## 2026-11-27 / 2026-11-28 UTC 生产实测

- 生产 Widget `surreal-ck-maplayer` 及 GitHub `production` 的 6 项运行配置已部署，`https://www.maplayer.top/trial/` 可渲染真实小组件。
- `POST /api/public/trial-request` 在缺令牌、伪造令牌或非法 Origin 时均返回 `403`。`POST /api/claims-portal/…/session` 缺令牌与无效令牌均统一返回 `401`（`claims-open-failed`）。
- 2026-11-28 UTC 生产限流实测：向 `POST https://l.maplayer.top/api/public/trial-request`（`Origin: https://www.maplayer.top`，合法 UUID `requestKey` + 伪造 `turnstileToken`）连续发起请求，第 1–12 次均返回 `HTTP 403`（`trial-verification-failed`，带 `Access-Control-Expose-Headers: Retry-After`），**第 13 次精确触发 `HTTP 429`（`public-rate-limited`，`Retry-After: 3`，`Access-Control-Allow-Origin: https://www.maplayer.top`）**，零垃圾记录入库。
- 2026-11-28T06:38:43Z 老板在真实浏览器访问 `https://www.maplayer.top/trial/` 完成真人 Cloudflare Turnstile 勾选提交，获取收件回执 `7db09d49a4a7f226cbb1925b0daf1049cc4e553bb648ca7ef7705f73ecf24a07`，生产库回读确认 `product_feedback` 与自动生成 `product_requirement` 均正确落库且联系方式零泄漏，随后完成双表清理归零。
- 2026-11-28 UTC 老板确认首期试点外部名册核验统一走 Web 浏览器端，旧版原生名册客户端 Turnstile 衔接移交主线 1（M-08）。
- 单测已覆盖失败关闭、跨 action 与 hostname、重放和边缘/源站限流。唯一余项为外部门户浏览器端复测（并入 `06` 生产 QA 结案）。[发布与验收手册](../../../docs/runbooks/public-entry-protection.md)

## 2026-12-15 P04.1 生产回执

- 生产版本 `90e41b3c51daaa0797a275f43f23904184c4991d`（deploymentId `49636867850-1`），测试 workspace `qa-p041-admin1215`，合成债权人 `P041 Synthetic Creditor` / `P041-ID-1215-A`。专属链接 token 不回写票据。
- 21:58:50Z 合成名册就位并由管理 UI 签发链接；22:00:01Z 未登录隔离浏览器打开链接并通过真实生产 Turnstile；22:00:23Z 姓名 + 识别码核验成功。
- 22:01:10Z 保存草稿；库内核对 `claim_submission` 为 `status=draft`、`principal=1250.5`，当时无 progress/attachment/supplement。
- 22:04:09Z 上传 30 字节合成附件；22:04:56Z 正式提交，回执编号 `CLM-4n338b7omk39hdge9pf6`；库内核对 `status=submitted`、`portal_stage=submitted`、`submitted_at=2026-12-15T22:04:44.323871038Z`，有一条 submitted progress 与一条附件元数据。
- 22:06:46Z 管理 UI 发送补正要求；22:08:11Z 债权人回复；库内核对 exactly 两条 `claim_supplement`：`manager_request` + `creditor_reply` 且 `request_id` 正确。
- 22:09:33Z 补正后再次提交；最终仍只有同一 `claim_submission:⟨4n338b7omk39hdge9pf6⟩`，`submitted_at` 不变，statement 更新，progress 不新增，supplement 不新增，附件元数据仍一条。
- 22:11:22Z 通过产品 UI 撤销 token；22:12:10Z test-kit purge 完成：`workspacesPurged=1`、`idpDisabled=true`、随后状态为 `purged`。
- 残留风险：生产源码中债权附件对象存储只有 put/get，无 delete 路径；workspace purge 后无法用产品路径证明该 30 字节 R2 对象已删除。未使用 SSH/root/生产服务器。

## Comments

- #323 已在 `cloudflare/edge-proxy.ts` 和 `server/src/public-entry/protection.ts` 接入双层限流及源站校验。#338 留存试用表单真人回执，#348 和 #365 补充门户、名册修复以及夹具和本地浏览器验证。
- P04.1 生产浏览器回执已归档在 2026-12-15 验证记录；剩余对象存储字节删除不是门户验收链路本身，需由附件保留/清理机制另行覆盖。

## 本次逐框复核（main 基线 #591）

- **P04.1**：2026-12-15 生产回执已闭环；见上方「2026-12-15 P04.1 生产回执」。
