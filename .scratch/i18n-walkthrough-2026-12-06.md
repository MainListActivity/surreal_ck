# 生产 Web 英文界面走查（第二轮）

**高 2 项、中 5 项、低 3 项。** 最影响主流程的是「从模板创建」的大面积未译，以及独立打开债权人会议参会链接时默认中文、无语言切换入口。

2026-12-07 UTC，在 [l.maplayer.top](https://l.maplayer.top/) 使用 Chrome 登录，在工作区切换器选 **English** 并核对页面语言 `en`。走查所用生产 Web 版本 [`d103ab076dcca155f35081d0d9a69d91f7d9c316`](https://l.maplayer.top/runtime-version.json)，部署 `47727490249-1`；准备期间见到较早版本 `c17dd75`，正式走查开始前已重新核对实际页面加载的入口包 `main-CUS8scUV.js`。视口为 1272 × 837 CSS 像素。

高 = 主流程关键操作或必要说明无法用英语理解；中 = 可见的局部中文、重要文字溢出或术语含义不清；低 = 不影响完成操作的显示或文案质量问题。

| 页面 | 位置 | 问题类型 | 原文 / 实际表现 | 严重程度 |
|---|---|---|---|---|
| 登录后首页 / 工作区切换 | 首页、侧栏切换器 | 未发现问题 | 首页、活动区和切换器的 `English`、`Admin`、`New workspace` 均正常。`简体中文` 是语言选项的自称，不计残留。只拥有一个工作区，未测试切换到另一个工作区。 | — |
| 工作簿与数据表 | 首页 `Create from template` → 模板库 | 中文残留 | 页名「从模板创建」；「选择一个业务模板，快速生成带预设结构的工作簿。模板由工作区维护，可由管理员增删。」「包含样例数据」「创建空台账」「使用此模板」「配置数据检查规则」均是中文，直接影响英文用户按模板创建。复现上一轮 H1 的模板页问题。 | **高** |
| 工作簿与数据表 | 新建 `Blank workbook` → `Sheet 1` 首列 / `Manage fields` | 中文残留 | 新建工作簿的默认字段为「名称」，未手工录入中文。该字段同样在创建会议的 `Display name field` 中出现，属同一问题，不重复计数。复现上一轮 M1。 | **中** |
| AI 对话 | `Ask Jiji` → 表格只读查询后的路由提示 | 面向用户的文案 | `rowAnalysisAgent: Count the records in the current test sheet using a read-only lookup.` 把内部代理标识 `rowAnalysisAgent` 直接显示给用户，没有可读的英文步骤名称。`Routing…`、`Sending` 和额度提示是英文；另一次简短问候已得到 `Hello there!`。 | **低** |
| 会议：创建 | `Manage creditors’ meetings` → 会议列表卡片 | 英文溢出 | `QA English Audit – Synthetic Creditors’ Meeting` 向左越出卡片约 26 CSS 像素，`Open` 和预约时间一行也伸出边界。桌面宽度下已复现，不是窄屏特例。 | **中** |
| 会议：创建 / 表决 | 会议列表的预约时间；已开启表决的截止时间 | 日期显示 | 实际相连为 `Scheduled time (Beijing time)2026-12-07 10:00:00` 和 `Deadline (Beijing time)2026-12-07 12:00:00`，标签与数值无空格/冒号。核对分别对应 `02:00Z` 和 `04:00Z`，北京时区换算正确；问题是分隔而非日期值。 | **低** |
| 会议：表决 | `Resolution matter type` 和 `Live statutory tally` → `Voting threshold` | 法律术语待核对 | 同一流程用 `Conciliation agreement (Art. 59(3): secured-only creditors have no voting rights)` 指「和解协议」，计票规则又用 `Bankruptcy settlement / special resolution (headcount > 50% and unsecured claim value ≥ two-thirds, Art. 97)`。`settlement` 也容易被读成普通债权清偿或结算，建议核对第 97 条对应的和解协议决议并统一用词；未发现这两段英文把阈值数值译错。<br>产品决定 **D36**：和解协议统一译为 `Conciliation agreement`。 | **中** |
| 会议：出席归档 | `Meeting archive` → 未匹配出席表 / 表决汇总表 | 中文标点 / 连写 | `No matching attendance table. Required fields:meeting_id、subject_id、name、attended、duration_ms、segments、timeline。`；`No matching voting summary table. Required fields:meeting_id、poll_id、title、version、option、label、count、weight、ballots。` 英文提示使用「、」「。」且冒号后无空格。 | **低** |
| 会议：外部出席 | 合成参会人用独立浏览器首次打开主持人生成的参会链接 | 语言入口缺失 / 中文默认 | 英文主持端生成的链接在无站点偏好的独立会话中显示「吉吉 · 名册会议」「访问码」「名册校对（如有要求）」「核验并参会」，本页无语言选择。先去应用登录页设为 English，再打开同一链接，才显示 `Access code`、`Roster verification (if required)`、`Verify and join`。链接本身未提供访客可发现的英文入口。 | **高** |
| 订阅与账单 | 试用账单空态；`View plans and upgrade` 目的页 | 未发现格式错误 | 试用空态为 `No paid subscription is linked to this workspace`。定价页为英文，观察到 `$6,900`、`$1,380 / year`、`$39 / seat / month` 与 ISO 政策日期 `2026-12-03`；未发现此访问地区的千分位或币种表现异常。不把定价页当作付费账单验证。 | — |
| 设置 | `Workspace settings` → `Content entitlements` → `Content access / Source` | 中英混排 | `Pro 试用（QA验收夹具） · LCA06 开放合成集 · Content projection pending delivery`；来源里另有 `Pro 试用（QA验收夹具）` 和 `Pro 试用（QA验收夹具）· v1`。是试用测试权益的数据标签，不是卡片通用标签未译；未验证正式套餐。复现上一轮 M4。个人设置所见为英文。 | **中** |
| 成员邀请 | 首页 `Invite collaborators` → `Add member` | 英文截断 / 横向溢出 | 弹窗默认位置截断 `Add member` 按钮右侧：按钮右缘比弹窗右缘多约 54 CSS 像素，并出现横向滚动条。空白时按钮禁用；仅用 `not-an-email` 触发浏览器本地校验，消息为 `Please include an '@' in the email address. 'not-an-email' is missing an '@'.`，未提交。 | **中** |

## 覆盖边界

- 只在测试工作区创建了空白工作簿、一条合成名册记录和一场合成会。首次开启表决时显示英文 `Could not open voting.`；随后启动媒体室并选定事项类型后成功开启 `QA-only Sample Resolution`，未确认第一次失败的原因。为合成参会人生成了测试通行证，只在隔离浏览器尝试，不发邮件；有效格式的访问码已填入，但人机验证未完成、提交按钮仍禁用，未验到实际入场、投票回执及有数据的归档。会议结束后已确认显示 `Ended`，本地通行证 CSV 已删除。
- AI 英文问候已返回；只读表格查询走到路由，离开页面时结果尚未返回，不把该次计数结果记为通过。未试其他代理、复核模型法律建议或通过 AI 修改表格数据。
- 没有付费工作区、发票或续费记录，未验证实际账单的地区币种、金额或续费日期；未开启任何 checkout 或创建付费订单。未发送邀请，也未触发成员新增请求，因此未验证服务器校验和成功后文案。未检查移动端/窄屏；不包含上一轮已单列的案件办理步骤。本轮未改代码、未提交、未开 PR。
