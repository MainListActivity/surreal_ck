# 选库等待和 499 的读法

Cloudflare 499 表示下游在边缘完成响应前断开。未登记原因的过去样本不能补分为主动取消或超时。应用的 origin 收到并返回过 200 与浏览器没收到头可以同时成立；不同地区或请求要对齐 UTC 窗口、路由和版本。

* 三个确切方法和路径：POST startup-workspace、POST switch-workspace、GET session/workspaces。收到响应才会有 `Server-Timing: origin;dur=…, edge_upstream;dur=…`；后者是 Worker 发起上游 fetch 到**收到响应头**，并非纯 origin 时间。上游 fetch 失败标为 `edge_upstream_fail`，无 origin 响应不补零。浏览器测到的其余时间含客户端排队、接入、返回路径，不能直接归因给网络；两只秒表的差含上游链路、代理和进入应用处理前的排队，不能拆作数据库等待。无响应头要另对边缘/源站日志，不能反推。
* D58 之后使用 `api_metrics_minute`，不再写旧 `api_metrics` 原始表；不恢复逐请求写。前者按分钟×路由×版本汇总状态和到头时间（非响应体耗时）；冷 isolate 未刷尾分钟、采集失败及排除合成流量会少计。源站不可达既有桶为 `/*unreachable`。它不是 Cloudflare 下游 499 计数。
* `workspace_request_ends` 是浏览器观察到的结束原因，不是对边缘 499 的逐笔匹配。受理任务实际开始后：`deadline` 是 15 秒截止；`superseded` 为改选取消单行只读复核；`session_changed`、`route_changed`、`unmounted` 为已知生命周期取消；`pagehide_pending` 只表示离开时未完成（含可恢复的页面）；其他无法识别的失败/中止保留 `unknown/caller_abort`。记录首个观察，不重复发。客户端阻止的双击根本没有网络请求，不是 499。X3 后，名单读取与启动共享 15 秒预算；旧 switch POST 仍不使用 startup 截止。
* phase 区分等响应头和 startup 已见头但在读正文；后者不能拿来解释“没收到头”。长短只记四档。只保留最近 7 个 UTC 日期，不用地址、账号、URL、令牌或逐请求 ID。DNT/GPC 不报，最多四条/页面，只在异常时发；新端点限流，断网、关页、浏览器丢弃和限量会漏报。不能把浏览器小计除以边缘 499 总数当成精确占比。
* creditor-announcements/progress 是一次 JSON 读取，不是 SSE。页面和工作区变更会中止请求，单列，不计入选库。

**区分在 Worker 内等在哪里。** UTC 2026-12-18 00:00 至 12-25 00:00（硬截止，逾期零写）。只对上面三条、无 query、非 DNT/GPC 和非已标识合成流量抽 1/4；每 isolate 每分钟最多 2 次抽中，再经既有限频绑定按固定键批准。入站、紧邻调用上游 fetch、收到上游头或上游抛错分别登记自己的 `ctx.waitUntil`，不等前一条计数，不等限频或 D1 才转发，不缓存或读取请求体。按入站 UTC 分钟×路由×阶段×固定耗时档汇总；硬截止后已有每日清理保留 7 个 UTC 日期，不增 Cron。按两天 922 个边缘请求估算平均约 346 次 upsert/天（3×1/4×922÷2；实际取决于抽样、失败和限频，非账户硬上界）。

`entered` 不是浏览器发出、边缘首次收到 TCP 或 Worker 被调度前的时间；`upstream_fetch_called` 是 Worker 开始转发，不是源站已收齐 POST。请求体按原逻辑边读边转发；拿到头前这段还可能包含上传、上游连接、排队或应用处理。各阶段可能单独丢失，不能拿差额当 499 数，分钟表也不能与 CF 总数作差归因。

异常唯一匹配的同源 PerformanceResourceTiming 给出 `connect_band`（connectEnd−connectStart）和 `start_band`（requestStart−资源开始，不代表上传完毕）。无匹配/跨页/被中止未登记=missing，重叠或多匹配=ambiguous，字段为零或无可用端点=hidden，两端均有效且相同=zero（可能复用或精度舍入，不能证明复用）。无计时不填 0；这些区间不是纯浏览器→边缘 RTT。导引浏览器另给对应实测毫秒，不收完整网址或关联 ID。

维护者只读查询（不要公开小样本地区标签、原始日志、账号或票据）：

```sql
SELECT route, sum(count) AS n, sum(b8+b9+b10) AS over_2500ms,
       datetime(max(minute_ts)/1000,'unixepoch') AS last_utc
FROM api_metrics_minute WHERE minute_ts >= (unixepoch('now')-172800)*1000
  AND route IN ('/api/session/startup-workspace','/api/session/switch-workspace','/api/session/workspaces')
GROUP BY route;

SELECT date(day * 86400,'unixepoch') AS utc_day, route, reason, phase, wait_band, sum(n) AS observations
FROM workspace_request_ends WHERE day >= CAST(unixepoch('now')/86400 AS INTEGER)-1
GROUP BY day,route,reason,phase,wait_band;

SELECT route,stage,band,sum(n) AS observations
FROM workspace_forward_stages WHERE minute_ts >= (unixepoch('now')-172800)*1000
GROUP BY route,stage,band;

SELECT route,connect_band,start_band,sum(n) AS observations FROM workspace_request_ends
WHERE day >= CAST(unixepoch('now')/86400 AS INTEGER)-1 GROUP BY route,connect_band,start_band;
```

不同地点各用本地可见 Chromium，从仓库根运行 `node web/e2e/perf/workspace-hops.mjs --guided-test-kit`。只普通登录一次、使用自己获批的合成工作区，不在 CI 中跑身份模式，不保存浏览器状态、截图、响应体或 HAR。结束后按 test-kit 规则清理。匿名 `--public` 只在全新浏览器读一次普通未登录响应，不读业务数据，不代替选库。输出仅有 UTC 开始、固定路由类别、状态、边缘机房缩写和阶段毫秒；没有头就是 null。两地只有匿名证据时，真实跨区选库必须标为未验证。

### 只读请求的窄重发（X3 / W5）

列表 GET 和 `startup-workspace` 的两种显式只读请求（仅 `listOnly:true` 或仅有效的 `recheckSlug`）在 5 秒仍未收到响应头，或收到成功响应头后 5 秒仍未读完正文时，可取消原 fetch，再发一次；两次共用 15 秒期限。已知失败状态（包括错误正文卡住）、即时网络错误、身份或页面变化、主动取消都不重发。浏览器自己选择连接，新请求不保证新建 TCP/TLS；第二次仍卡住仍可能超时。不缓存工作区资料或票据。

`read_retry` 表示为了重发只读请求而主动取消；结合 phase 区分等响应头与等正文，与 deadline / 页面离开分开统计。不能把客户端每条取消对应为一次边缘 499。旧版列表 GET 没有显式 15 秒期限，新列表 GET 采用与启动请求一致的总期限。

普通启动（包括空 JSON 和显式选库）与旧 switch POST 不重发：条件绑定可变更库内成员和登记、角色纠正，选择记录会更新 `last_selected_at`，且 IdP 的 scope 调用可另签一张票。即便原票带库也不能在前端推定本次无副作用。如果要重发写操作，需覆盖跨进程只执行一次、签发后丢响应的恢复、两次间撤权再核验等完整契约；不能仅加请求 ID 或进程内缓存。OIDC 换票 POST 不在范围内。

**选库写路径的重发前置（未启用）。** 不能把浏览器超时当成事务回滚，也不能只在 Origin 上缓存 200。现在 `switchWorkspace` 的本库成员写入和 `_system` 登记/选择时间写入没有同一操作回执；IdP 的 `/scope` 另行签发，Origin 收不到结果时不能区分“未签发”与“已签发但回包丢失”。重复请求真实到达时两处都会重新执行现有流程。

要上线写路径重发，需按以下顺序落地，且两边部分更新时必须拒绝重发：

1. Origin 在同一个跨库事务里写入工作区绑定、`last_selected_at` 与操作回执。以不可复用的限时请求 ID、认证的租户/主体、原会话票摘要、路由与规范化目标绑定回执；相同 ID 不同参数拒绝，过期请求即使回执已清理也拒绝。回执恢复不得选择另一工作区。
2. IdP 只给现有机密客户端提供单独的带回执签发协议，不动 OAuth 换票。持久去重放在签发端，签完后先提交回执再交付，Origin 丢回包后只能取回原来的签发结果。短期回执不得存可直接使用的票据；如需要返回逐字相同的原票，需采用绑定该次登录与客户端临时密钥的密文回执，原票、临时密钥不写库、不进日志或缓存。未提交的结果不是已发票；无法证明阶段时停止，不另签以求成功。
3. 重复请求仍重新核对账号/会话未吊销、成员资格和当前角色；撤权、降级或票到期后不回放旧票。保留原有的签名、发行方、受众和工作区校验。隔离环境需要用真实 fork 与 IdP 验证并发、两服务各自重启、两段断包、过期清理、改参数、跨用户和撤权负例，再放开前端重发。

本地隔离浏览器对照（须先安装 Playwright Chromium，可设 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`）：从仓库根运行 `bun web/e2e/perf/workspace-read-retry.local.mjs`。三种网络故障（未发出、边缘未回头、成功响应中途停住）均只在 loopback 模拟；单发控制组和重发组用同一 15 秒期限，报告请求次数、边缘收到数、耗时及合成结果，不访问生产。
