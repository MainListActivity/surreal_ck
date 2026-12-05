# 执行者派工台账

更新：2026-12-04。负责人 Claude 评审、合并、部署、生产验收；执行者只开 PR，CI 全绿即停。
监控：`scratchpad/backlog/monitor.sh` 每 10 分钟查 codex（paseo）与 Devin Bots（ego dev 配置）状态；空闲即派下一项，额度耗尽即把在途任务连同分支、PR 交给另一个执行者。

## 执行者（12-05 00:10 UTC 更新）

| 执行者 | 当前任务 | 分支 / PR |
| --- | --- | --- |
| Anita（Devin Bot） | 告警进公司系统：operations 仓 `ops_alert` + `route:incident`；surreal_ck 告警出口 | #442 + operations PR |
| Emmy（Devin Bot） | Web LIVE 重连退避与后台暂停（12-03 事故应用侧） | #441 |
| codex 3e2837c0 | 一键交付 04 云模块（无账号，假适配器 + tofu validate） | feat/delivery-cloud-modules |
| codex 154d81d3 | 协作者门户 07 异议记录纳入导出 | feat/portal-objection-export |

12-04 合入 main 24+ 个 PR（Paddle 全套、英文化 1–3 阶段、一键交付 02/03、订阅→配额、法律留存、备份修复 #440 等）；合并队列：#438 → #437 → #439。生产 SurrealDB 12-04 22:41 切 fork `.4`；写栅栏开关计划 12-05 19:45 备份成功后开启。

## 待派队列（按优先级）

1. 一键交付 issue 04 真实账号验收（代码 codex 在做；需要四家云测试账号）
2. 英文界面生产走查（第 3 阶段合入后）
3. 反馈系统早期体验申请 24 个月到期删除（`.scratch/marketing-multi-region/issues/05-feedback-trial-retention.md`，在反馈系统所在仓库）
4. 员工 reconcile 优化；SurrealDB 双份日志；业主端重连体验改进

负责人自己做（需要生产 SSH）：SurrealDB 内存增长调查、生产切换与验收。
