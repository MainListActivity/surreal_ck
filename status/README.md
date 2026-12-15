# 吉吉服务公告

纯静态、人工确认后发布。不是健康探针，不调用业务服务，不自动公开内部告警。仓库和历史均公开，不要提交个人信息、内部标识、原始日志、凭据或未核实的推测。

## 独立 Cloudflare Pages 项目

- 项目名 `surreal-ck-status`，连接本仓，生产分支 `main`，预览分支关闭。
- 根目录 `status`；无框架，Node 22，构建命令 `node build.mjs`；输出目录 `dist`。不需要依赖，设置 `SKIP_DEPENDENCY_INSTALL=1`，不设置密钥、Functions、分析脚本或业务绑定。
- 构建监视路径仅包含 `status/*`（仓库根相对）；单独确认仓库原有 CI 和主站发布仍按各自触发条件运行。此过滤器只管本项目。
- 先核验项目的 pages.dev 地址，再从项目 Custom domains 添加 `status.maplayer.top`，由域名管理员确认 DNS、证书及现有通配路由排除。确认两个地址免登录、无跨站请求，主服务不可达时也能直接打开。保留备用联系渠道应对平台级故障。

## 发布

只改 `notices.json`，更新整页 `updated`，按新到旧维护 `notices`。时间一律 UTC 秒精度。公告的 `at` 是最近确认时间，不晚于 updated。状态限 investigating、monitoring、maintenance、resolved。未结束公告需给出晚于 updated 的 next；已恢复须设 null。中英文各 1–800 个字符，纯文本说明影响范围、开始时间和可用的替代方法。例（演示，勿发布）：

```json
{
  "updated": "2026-01-01T10:00:00Z",
  "notices": [{
    "state": "investigating",
    "at": "2026-01-01T10:00:00Z",
    "next": "2026-01-01T10:30:00Z",
    "zh": "09:50 UTC 起部分用户登录延迟。请稍后重试。",
    "en": "Some sign-ins have been delayed since 09:50 UTC. Please retry later."
  }]
}
```

在本目录执行 `node --test build.test.mjs && node build.mjs`；用本地静态服务器预览 dist。字段、状态、时间或文本校验失败即构建失败。走正常 PR、门禁与合并，检查 Pages 的部署 SHA、两域页面时间和双语内容。旧页仍可读不代表新公告已发布。恢复须经业务复测后更新为 resolved；误发布走更正 PR，必要时从 Pages 回退至已核实的部署并同步修正 main。
