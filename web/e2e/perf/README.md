# 生产冷启动测量

仅从 main 手动运行 Web cold start。默认 public 不读取 QA 凭据。qa 追加现有 prod-qa 的专用工作区及首张工作簿，要求已有可见的表格，不创建数据。compare 另做 #847 对照。不要为临时分支、任意 URL 或任意代码开放凭据。

- public 包括 www 首页、应用发现页、退出登录页、两张表单占位页及匿名访问应用根路径后的 IdP 登录页。根路径的 LCP、就绪和 TBT 按最终文档计，流量含跳转。仅发现和退出登录页截图。每次匿名导航用全新浏览器上下文。
- QA 复用同一标签的浏览器会话，禁用缓存并绕过 Service Worker。只输出预定义分组和数值，不输出网址、页面内容、凭据、截图或 trace。日志阶段 1–5 依次表示配置、登录、工作区、工作簿、预览构建匹配。
- 桌面 1480×940，移动 390×844 DPR 2、CPU 4 倍减速、150 ms、下行 1.6 Mbps、上行 750 kbps。使用默认 Chromium 协议协商。每组取 7 次有效导航，最多尝试 10 次。分组不完整则失败，保留其他完整组。版本在测量期间变化时舍弃该批。
- lcp / ready 为毫秒，分别为末次 LCP 候选及页面目标可见时间。观察至就绪后 4 秒，若脚本未收齐最多再等 8 秒。tbt 为 FCP 至观察截止的主线程长任务超出 50 ms 的合计毫秒数，非 Lighthouse 的 TTI 窗口。js 为 CDP 已完成脚本请求 encodedDataLength 之和（字节），requests 为 HTTP(S) 请求次数（含重定向）。p75 取升序第 ceil(0.75 n) 项。保留原始顺序和尝试数。
- compare 同一轮先真生产，再轮换 control / preview。后二者在内存提供相同生产 HTML，仅 preview 使用固定 SHA 和摘要校验过的 #847 Vite 构建生成的页面预载逻辑，并映射回生产包名。JS、CSS、接口均来自生产。排除 HTML 网络时间，按同轮配对判断方向，不将两者当作正式生产 LCP。预载规则发生变化时需重新审查对照，不能沿用旧构建。


## 400 kbps 主应用三段测量

在执行器所在网络上运行。正式域名所在 POP 不等于执行器所在城市，云代理的读数不能当作本机用户读数。先从 `web/` 确认已按仓库锁版本安装依赖，并执行 `pnpm exec playwright install chromium`。下列脚本不安排定时任务，不要求 API token 或仓库 secret。

```bash
# 无登录态：打开生产首页直到看到 IdP 登录输入，不点提交。默认 3 次新上下文。
node e2e/perf/startup-probe.mjs --mode public --device mobile --profile weak

# 操作者在临时 Chromium 中按提示正常登录。准备一个一次性 test-kit 工作区，
# 仅有一个合成工作簿，首张表有一列普通可编辑文本及一行非空合成数据。
# 用实际合成 slug 替换 qa-example；不要把密码、链接或票据放进 shell。
node e2e/perf/startup-probe.mjs --mode guided --workspace qa-example --device mobile --profile weak
```

把 `--device` 换成 `desktop` 比较 1440px（手机 375px）；`--profile 4g-profile` 是浏览器模拟 10 Mbps 下行/2 Mbps 上行、80 ms 延迟，不代表真实蜂窝接入。弱网是双向 400 kbps、400 ms 延迟。鉴权模式每次用新的临时上下文，最多 5 次，建议默认 3 次。只通过页面开选择器、看表格和打开单元格输入，不填单元格、不提交写入。真实登录由操作者在可见浏览器完成，程序不接收账号、密码或一次性链接。只用自己的 test-kit 合成工作区；验证完由开通者 purge 并核对。不要改用已存在的生产巡检身份。

本地隔离构建可加 `--base http://127.0.0.1:PORT`，需预先启动配套本地 IdP、origin 和同版 fork 测试实例，把已构建的真实 Web 指向这些服务，并按相同要求建合成表。仅支持环回 HTTP 或固定生产域名；没有绕检查的 fixture 模式，不导入、不复用浏览器存储。建议对改前/改后固定同一套隔离服务、浏览器和条件重复测量。生产版本在一次比较期间不一致时，该次样本无效。不建议在刚发布或数据库换版的窗口取样。

口径：

- `login` 从发起首页导航到首次看到登录输入，包含跳转，不含人工输入。
- `workspace` 从回调文档提交（commit）到工作区选择器有可点击行；人工登录时间不计。再次打开是同一合成账号、保留缓存的整页导航。
- `editor` 从打开已有工作簿到输入框可编辑；`readMs` 分别量到真实表格首行可见。再次打开是原标签保留缓存整页刷新，并重新得到可编辑状态。
- `responseBytes` 用 CDP 的 encodedDataLength，只算该阶段完成的 HTTP 缓存/网络响应；不含请求体、未结束的响应或 WSS 流量。`httpRequests` 含重定向；`documentRequests` 和 `representativeGates` 单独给文档轮次和已知串行节点，不能把并发请求或 WSS 帧数当成等量 RTT。代表时间线取该段时长居中样本。
- 终端仅显示固定标签、版本 SHA 和数值，不输出账号、slug、链接或参数，不导出截图、HAR、trace、浏览器 profile 或 storage state。不要用带登录态的模式跑公开 Actions，也不要把 DevTools 原始事件附到公开 PR。

仪表自测：`node --test e2e/perf/startup-probe.test.mjs`（不会打开浏览器或访问生产）。
