# 执行者派工台账

更新：2026-12-05。负责人 Claude 评审、合并、部署、生产验收；执行者只开 PR，CI 全绿即停。
监控：`scratchpad/backlog/monitor.sh` 每 10 分钟查 codex（paseo）与 Devin Bots（ego dev 配置）状态；空闲即派下一项，额度耗尽即把在途任务连同分支、PR 交给另一个执行者。

## 执行者（12-05 12:50 UTC 更新）

| 执行者 | 当前任务 | 分支 / PR |
| --- | --- | --- |
| Anita（Devin Bot） | 第二笔 sandbox 交付订单：擦除前主机补证 0600/age 头、413 CORS 浏览器验收、退款 | 生产验收 |
| Emmy（Devin Bot） | ma_hono 品牌卡英文生产验收、#459 续费绑定 sandbox 验收、#462 部署后权益块双语 | 生产验收 |
| codex 5e5dd0ec | Paddle 正式环境托管自动开通开关（迁移 062） | #460 |
| codex d075b8f7 | 自部署客户维护窗口升级 | feat/self-host-maintenance-upgrade |
| codex c5aa6f20 | 一键交付第二批云模块：腾讯云、Hetzner（离线验证） | feat/delivery-cloud-batch2 |

codex 额度：每 5 分钟 `paseo usage` 检查；恢复后 `paseo agent reload` 再督促。codex 的活不转给 Devin，直到 codex 周额度耗尽。

12-04 合入 main 24+ 个 PR（Paddle 全套、英文化 1–3 阶段、一键交付 02/03、订阅→配额、法律留存、备份修复 #440 等）；合并队列：#438 → #437 → #439。生产 SurrealDB 12-04 22:41 切 fork `.4`；写栅栏开关计划 12-05 19:45 备份成功后开启。

- 12-06 01:42 UTC codex 周额度耗尽（5h 仍 52%）。在途：d075b8f7 交付服务自动更新（#477）、c5aa6f20 交付状态加密备份、70765550 issue 台账对齐；额度恢复后 reload 续做，不转给 Devin。

## 待派队列（按优先级，12-07 更新）

在途：codex（周额度剩约 5%，5h 窗口 09:27Z 恢复）70765550 #496 解冲突并改迁移号 070 → 英文化第 5 阶段；d075b8f 修 #511；c5aa6f20 复核已合入的 #515。Anita：托管订阅生命周期（D40 期望已定，补测试/修缺口）。Emmy：#522 待 069/070 合入后改 071 并适配 #526 异步路径。
待合并：#526（试用异步，迁移 069）→ #496（070）→ #522（071）；#511 待修。

1. 一键交付 issue 04 真实账号验收（需要四家云测试账号）
2. #509 主机侧 journald 去重（负责人，安静窗口）；SurrealDB 迁到 #474 drop-in 模板（保持排空开关 true）
3. 老板待定：新用户默认试用资格（D27）、价格页 14 天 Team 试用与 7 天不一致、套餐是否含法律内容库（D38）、Paddle 正式环境价格映射

负责人自己做（需要生产 SSH）：SurrealDB 内存增长调查、生产切换与验收。

## 12-08 待 Devin bot 额度恢复（约 12-13）后的验收
- 访客等候室全链路（#557 修复 MEETING_GUEST_ORIGIN 漏配；自 #309 / 2026-11-26 起生产不可用）：QA 主持人账号建可邀请访客的会议 → 访客入等候室 → 主持人放行 → 媒体/聊天。
- #534「无有效内容授权」卡片生产截图（qa-billing-1206，中英）。
- 验收缺口任务（#567/#569/#570，生产 e0f668dd）的登录态核验：VO04 办公室页（管理员/普通成员，动作可见性、office-request 解决后唤醒、无新增 office 代理）；/ops/ 运营配额动作（fresh preflight、确认后 202、archived/keyset 分页、清空 billing account 被拒）；MCP OAuth 全链路 discovery→授权→tools/list 与撤销即失效；客户 token 访问 /api/ops/* 得 401/403。
- RecordPicker 修复（#580，优先）：编辑器内引用字段搜索并选中一条记录，徽章应立即显示 displayKey 名称，而不是裸 table:id。另外冒烟排序/筛选下拉、ShareModal/AddRecordModal/LeaveDraftModal 的焦点陷阱和 Escape，以及 SideNav 工作区切换面板（D45）。
- claims-vertical 登录态（#573/#576）：中文表头多 sheet xlsx 导入闭环、行分析领域提示（模板与非模板对比）、提案确认写回（重放 409）、债权人门户有效 token。
- VER/VO 登录态（#579）：员工生命周期（requestKey 幂等、participant 403、pause/resume/retire）、办公室纵切 bootstrap、每日债权提醒、ops 员工运行时 health。
- #511 断线续读：QA 会话制造一次断线，回贴同一 runId 的恢复响应、最终交付和账本回执（PR 评论里有只读查询）。
- #550 试用单次消费：给 qa-pro-trial-single-use-550 计费账户授予一次资格，用该账户开通试用；运营 GET 读回 eligibilityState=consumed、eligible=false、eligibility.enabled=false、consumed_at 非空、consumed_workspace 指向本次工作区。
- #551 转写额度帧检查（生产 925b408b）：QA 账号把转写额度用尽后确认会议转写即时停止并提示额度；生命周期变更（降级/到期）后无需重登即生效。
- #577 英文化第 5 阶段 + 迁移 096（生产 e57c35f4，49 个工作区均为 96）：/en 下三个业务页面无中文残留；名册回执按 096 新行为写入并可读回。

## 12-08 16:10Z codex 周额度耗尽交接
- d075b8f7：#511、#550 已合入，生产只剩 QA 账号核验（见上）。
- c5aa6f20 的 #551、70765550 的 #577（迁移 096）：都卡在同步主干后的最后一轮 CI，转交 Devin Free 会话 c5a6aa22，负责合并、发布、生产验证和报告。
- codex 周额度于 12-14 09:38Z 重置。
