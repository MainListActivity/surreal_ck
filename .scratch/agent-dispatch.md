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

## 待派队列（按优先级）

1. 一键交付 issue 04 真实账号验收（代码 codex 在做；需要四家云测试账号）
2. 英文界面生产走查（第 3 阶段合入后）
3. 反馈系统早期体验申请 24 个月到期删除（`.scratch/marketing-multi-region/issues/05-feedback-trial-retention.md`，在反馈系统所在仓库）
4. 员工 reconcile 优化；SurrealDB 双份日志；业主端重连体验改进

负责人自己做（需要生产 SSH）：SurrealDB 内存增长调查、生产切换与验收。
