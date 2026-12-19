# 吉吉服务公告

纯静态、人工确认后发布。不是健康探针，不调用业务服务，不自动公开内部告警。仓库和历史均公开，不要提交个人信息、内部标识、原始日志、凭据或未核实的推测。

## 独立 Cloudflare Pages 项目

- 唯一目标是既有 `surreal-ck-status`，生产分支 `main`。发布不依赖 Cloudflare GitHub App，也不创建 Pages 项目、DNS、预览或 Functions。`status.maplayer.top` 的代理 CNAME 是人工建立的，备用地址是 `surreal-ck-status.pages.dev`。
- 变更 `status/` 后走 PR，`Publish public status page` 在 main push 后等待同仓、同一 SHA 的主干 `Quality gate`。有无关合并取消旧门禁时，只接续发布输入相同且自身已过门禁的新 SHA；过期公告不再上传。状态页不调用任何业务发布或告警接口。仓库原有主干发布独立运行。
- 使用已有 production 发布身份，不新增 Secrets；只在固定项目的 Wrangler 上传步骤提供 Cloudflare 凭据。CLI 与现有生产 Wrangler 同版。Pages CLI 不支持自定义 `-c`，实际命令使用绝对 `--cwd`（独立空目录）和绝对静态产物路径，仅上传 `index.html`、`style.css`、`_headers`。无需依赖 Pages 的 Git 构建设置。
- 上传后在无凭据步骤逐一比对两个域名的 HTTP 200、无重定向、正确 MIME 与本次 HTML/CSS SHA-256。两个旧站点相同不算通过；日志逐项记录 UTC。直传在 Cloudflare 中可显示 `ad_hoc`：自动化的证据是对应 main push 的 Actions 运行、认证过的 SHA 与双域读回，不是 `github:push` 标签。

## 发布

只改 `notices.json`，更新整页 `updated`，按新到旧维护 `notices`。时间一律 UTC 秒精度。公告的 `at` 是最近确认时间，不晚于 updated。状态限 investigating、monitoring、maintenance、drill、resolved。未结束公告需给出晚于 updated 的 next；已恢复须设 null。中英文各 1–800 个字符，纯文本说明影响范围、开始时间和可用的替代方法。例（演示，勿发布）：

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

在本目录执行 `node --test *.test.mjs && node build.mjs`；用本地静态服务器预览 dist。字段、状态、时间或文本校验失败即构建失败。走正常 PR、门禁与合并，检查 Pages 的部署 SHA、两域页面时间和双语内容。旧页仍可读不代表新公告已发布。恢复须经业务复测后更新为 resolved；误发布走更正 PR，必要时从 Pages 回退至已核实的部署并同步修正 main。

演练使用 `drill`，两种语言都明确没有服务影响。演练前备好撤回 PR，只移除这一条，不动真实公告；两域确认后立即提交撤回，等两域再读回。不要把解除时间写成提前准备文件的时间，实际公开与解除时间以 Actions/独立读回为准。若发布失败，以未验证处理，优先更正或还原该次公告的 PR；紧急时由授权操作人在已有 Pages 项目 surreal-ck-status 的 **生产** 部署中回退到事先核对的上一个成功部署，随后核对两域及 main。不触碰业务站、Worker、数据库或 DNS。
