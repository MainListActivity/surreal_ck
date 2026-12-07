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

## 第三轮

| 步骤 / 页面 | 位置 | 问题类型 | 原文 / 实际表现 | 严重程度 |
|---|---|---|---|---|
| 主持端／创建名册会议 | `Display name field` 字段选择器 | 中英混排（继承表字段） | 表单为英文，空白表默认字段名仍是「名称」，在会议选择器中沿用；不是选择器标签未译。 | **低** |
| 主持端／会议列表 | 并排的会议卡片 | 英文溢出 | 在 1272 CSS 像素宽视口，长标题 `QA only – External Creditor Attendance and Voting Retest` 超出卡片边框并挤入相邻卡片区域；计划时间行也越界。 | **中** |
| 访客端／链接核验 | 核验表单及页首 | 缺少语言入口 | 本轮先在同一未登录的 Chrome 配置中从产品登录页选 `English`，再打开外部链接，页面显示 `Jiji · Roster meeting`、`Access code`、`Verify and join`，但核验页本身无可见语言切换入口。本轮没有重新测无语言偏好时的默认语言。 | **中** |
| 主持端／表决 | `Matter type` 和 `Live statutory tally → Voting threshold` | 法律术语不一致 | 事项显示 `Conciliation agreement`；第 97 条阈值的英文选项仍为 `Bankruptcy settlement / special resolution (headcount > 50% and unsecured claim value ≥ two-thirds, Art. 97)`。按产品决定 **D36**，和解协议统一译为 `Conciliation agreement`。本轮未改变阈值配置或作法律有效性验收。 | **中** |
| 访客端／投票与网页回执 | 表决资格提示、提交按钮、回执 | 英文状态表述不清 | 提示 `you cannot vote on an undetermined claim unless the court sets a temporary amount`，但可点 `Cast vote`、选 `Approve` 并提交；网页只显示 `Vote recorded: Approve`，没有就近提示已留存但不计入有效票。主持端和导出均证实有效票数为 0；本项是文案区分问题，不是计票异常。 | **中** |
| 访客端／个人回执 PDF | `Download personal receipt (PDF)` 打开的 PDF | 重要产物未译 | English 网页下载的 PDF 标题仍为「会议表决个人回执」，其他标签及资格说明也是中文，标题数据与所选项 `Approve` 为英文。与网页、主持端明细显示的回执号一致。 | **中** |
| 主持端／会议及通行证；访客端／回执 | 计划时间、核验时间、投票截止与提交时间 | 时间分隔／时区不一致 | 主持端 `Scheduled time (Beijing time)2026-12-07 10:00:00`、`Deadline (Beijing time)2026-12-07 10:30:00`，访客回执 `Submitted (Beijing time)2026-12-07 09:46:10`，标签和值黏连；主持端通行证 `Verified 12/7/2026, 1:45:16 AM` 使用本机 UTC 时间却不标时区，而附近的会议时间用北京时间。对照归档时间，未发现北京时间换算错误。 | **低** |
| 主持端／闭会归档 | `Meeting archive (three AI-ready tables)` 的三个表选择器 | 自动生成的表名未译 | 本轮在 English 下点 `Create and link archive tables`，三个新表显示为 `Untitled workbook / 《会议签到归档》`、`Untitled workbook / 《会议表决统计》`、`Untitled workbook / 《会议逐票明细》`。写入成功提示为英文。 | **中** |

## 第四轮

| Check | Expected | Observed | Pass/Fail |
|---|---|---|---|
| 1. 产品 UI 准备债权 | 新建合成案件与名册；U 核定为无担保普通债权；S 核定为有财产担保且不放弃优先受偿 | U／S 均通过申报门户上传合成附件并提交。主持端受理、进入审查、逐笔审定并发布两份结论：U 普通债权 CNY 400；S 有财产担保债权 CNY 600，未勾选「已放弃优先受偿权」；其余分项金额填 0，未设置临时表决权。主持端显示「已公布 2 笔」，访客入场后分别显示 CNY 400 无担保表决额及纯担保资格提示。 | 通过 |
| 2. 独立访客核验、放行和媒体 | 为两人签发访问码通行证；两位访客通过外部链接验证，经主持人放行后实际连接媒体 | 新建合成名册会议。U、S 分别在新普通 Chrome 配置中设 English，点击 Turnstile 并输入各自访问码；候客室与通行证状态证实两人核验，主持人逐一放行、开启媒体房间；两人均以 `Listen only` 连入。 | 通过 |
| 3. 表决 1：U 的票有效 | 普通事项 `Other`；只有 U 投赞成；赞成计 1 人、CNY 400 | 主持端 `Approve 1 / 400`、`Reject 0 / 0`，逐票仅有 U；归档标注 U 为 `counted=true`、`effectiveWeight=400`。 | 通过 |
| 4. 表决 1：第 64 条双重多数 | S 虽不投票且无无担保金额，但对普通事项有权、已出席，所以人数 2；金额仅 U 的 CNY 400。预期 1/2 = 50% 不满足 > 50%，400/400 = 100% 满足 ≥ 50%；议题不通过 | 主持端人数明细含 U、S；金额明细仅 U。人数为 1/2、金额为 CNY 400/400；归档 `countPassed=false`、`weightPassed=true`、`passed=false`。 | 通过 |
| 5. 表决 1：回执与计票一致 | U 的网页及个人 PDF 均记为赞成；同一回执号和提交时间可在主持端逐票明细核对 | 网页 `Vote recorded: Approve`；Chrome 打开的实际下载 PDF 也显示 `Approve`、无担保表决权 400 元。回执号与网页、主持端逐票相同；提交时间均为北京时间 10:17:19。 | 通过 |
| 6. 表决 2：第 59 条第 3 款排除 S | 事项类型 `Conciliation agreement`；S 反对票保留但不计，U 赞成票计入 | S 网页显示反对票已记录；主持端 `Ballot details (2)` 保留两人的票。U 赞成 1 人、CNY 400；S 反对标注 `No voting rights (Art. 59(3)); not counted`，有效反对 0 人、CNY 0。归档分别为 `true/400`、`false/0`。 | 通过 |
| 7. 表决 2：人数、金额基数 | S 从人数基数排除；金额仍为 CNY 400。预期 1/1 与 400/400，均为 100% | 主持端两项条件均为 `Met`，人数与金额明细均仅 U；归档基数为 1 人、CNY 400，两项均为 true。 | 通过 |
| 8. 闭会与归档 CSV | 实际下载三种 CSV；记录两人出席、两议题、三张最终选票；逐项核对基数和计票标记 | 已结束会议。出席 CSV 为 2 条 `Attended`；`Voting summary CSV` 为 3 张最终选票；`Archived ballot details CSV` 为 4 个议题选项行，嵌入的逐票状态、两组法定基数和结果与主持端一致。 | 通过 |
| 9. 本地通行证清理 | 删除原始与补发通行证 CSV，证据包不含原始导出 | 删除 3 份本地通行证 CSV，下载目录及本轮设置目录均未找到通行证 CSV。原始归档 CSV、个人 PDF 不入证据包，仅附脱敏截图。 | 通过 |

| 步骤 / 页面 | 位置 | 问题类型 | 原文 / 实际表现 | 严重程度 |
|---|---|---|---|---|
| 主持端／案件办理 | 名册、子项审定与止息重算 | 中英混排 | 导航为 English，业务区仍显示「债权人名册」「子项审定与止息重算」「对外审查结论」。 | **中** |
| 申报访客／债权申报 | 申报和附件表单 | 默认中文 | 普通 Chrome 的申报链接进入中文表单，显示「申报明细」「选择并上传附件」「正式提交申报」；Turnstile 提示为英文，页面未见语言入口。本轮未在申报专用配置中预置产品 English，与会议访客配置分开。 | **中** |
| 主持端／会议管理 | 并排会议卡片 | 英文溢出 | 较长英文议题会议标题及 `Scheduled time (Beijing time)` 行超出卡片边界并挤到相邻卡片。 | **中** |
| 主持端／表决 | 阈值名称 | 法律术语不一致 | 事项类型正确显示 `Conciliation agreement`；第 97 条阈值仍显示 `Bankruptcy settlement / special resolution (headcount > 50% and unsecured claim value ≥ two-thirds, Art. 97)`，与 D36 的统一译法不一致。本轮未切换到该阈值。 | **中** |
| 访客端／和解协议 | S 的资格提示、投票与网页回执 | 状态表述不清 | 同一页面提示 `You cannot vote on conciliation agreements`，却允许 `Cast vote`、确认并显示 `Vote recorded: Reject`；网页回执没有就近说明“已记录但不计”，主持端和归档才明确区分。 | **中** |
| 访客端／个人 PDF | U 的个人回执 | 英文产物未译 | PDF 标题为「会议表决个人回执」，字段标签和第 64 条资格说明也是中文，选项 `Approve` 为英文。 | **中** |
| 访客端／网页回执；主持端／议题 | 北京时间字段 | 格式 | `Submitted (Beijing time)2026-12-07 10:17:19` 与 `Deadline (Beijing time)2026-12-07 11:00:00` 标签和值相连；本轮核对未发现换算偏差。 | **低** |
| 主持端／闭会归档 | 归档表选择器 | 继承的中文表名 | 英文选择器显示已有表名「《会议签到归档》」「《会议表决统计》」「《会议逐票明细》」；本轮复用既有表，未验证新建时的命名。 | **低** |
