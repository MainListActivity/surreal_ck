# 数据留存与隐私请求

责任人：经营者 **Yuanxin Yang**。对外入口以[隐私政策](https://www.maplayer.top/legal/privacy/)的联系邮箱为准；使用已有受限数据库运维会话，在 `_system` 执行下列操作。不要将邮件正文、身份核验材料、导出的数据、凭证或含个人信息的查询结果发给日志、工单或聊天。

## 托管订阅结束

1. 从合同、账单或支付处理方核实**实际服务结束时间（UTC）**、托管交付、工作区 ID 及客户管理员身份。取消续订意向、支付失败、试用到期、变为免费配额或 Private Cloud 支持到期都不是此处的订阅结束证据。核对没有续订、替代订阅或法律保全；在受限运营记录中保存依据与通知时间。
2. 在服务结束时通知管理员：截止时间为结束后 **30 × 24 小时**（写明 UTC 和客户时区），确认其原有工作区访问权限仍可用，说明编辑器的工作簿 CSV 导出及资料下载方法。对 CSV 未覆盖的附件、业务记录，以及无法使用界面导出的情况，由运营在核验授权后协助导出经审查的客户数据；先用安全通道交付，不交付原始数据库转储、其他租户数据、内部控制面或凭证。不能提供导出时必须设置保全并升级给经营者，不得让窗口在客户无法访问时静默结束。
3. 只有确认结束和导出可用后，登记实际结束时间。例中的记录 ID 和日期均为占位符；不要通过归档、移除成员、禁用登录或撤销导出权限提前关闭窗口。

   ```surql
   UPDATE workspace:example SET hosted_subscription_ended_at = d"2026-01-01T00:00:00Z"
     WHERE status = "active" AND hosted_purge_started_at = NONE
       AND test_expires_at = NONE AND test_origin = NONE RETURN id, hosted_subscription_ended_at;
   ```

4. 续订或判断有误，立即在确认未进入拆除时把 `hosted_subscription_ended_at` 改为 `NONE`；出现合法保全时设置 `hosted_retention_hold = true`。运营必须串行处理同一工作区的续订和结束确认，不应在到期拆除期间为该工作区新建订阅。进入拆除后禁止取消拆除或重新开放工作区；失败告警按拆除重试处理。
5. 正式后台每 15 分钟扫描。仅处理明确标记且窗口已满的记录，跳过测试库、保全及仍有有效或计划中订阅项的记录。拆除先归档，再复用工作区 teardown；无记录或库已删除时可重入。检查 `[legal-retention] hosted.purged`，出现 `hosted.purge-failed` 或循环超时立即调查；不要手工使用另一套删库逻辑。离线备份不即时改写，按[备份轮转](./surrealdb-offsite-backup.md)失效；将到期清单用于隔离还原复核，防止把已删除数据重新上线。

## 早期体验和试用表单

- 中文试用和英文早期体验申请共用 `marketing_trial_request`。仅处理尚未到期的申请：在受限运维会话先查 `SELECT id, received_at, page FROM marketing_trial_request WHERE expires_at > time::now() ORDER BY received_at DESC LIMIT 50;`，需要回复时才按指定回执记录读取联系字段。值班每日查看新申请，不另外建立长期个人信息副本。
- 首次接收后保留 24 个日历月（UTC；闰日无对应日期时取二月末），重试不延长。每 15 分钟仅清理到期申请；通过 `[legal-retention] trial.expired` 核对批次。历史申请曾写入独立反馈系统，本仓库不拥有该数据。上线前由经营者通知该系统的负责人按原始接收时间清理到期申请、配置 24 个月自动清理并检查派生副本；不能确认时间的记录单列复核，不迁移到新表或重置时间。
- 演练时设置 `LEGAL_RETENTION_MODE=dry-run`，确认 `hosted.dry-run` 和 `trial.dry-run` 的候选计数；不写记录或删库，隐私提醒不受影响。恢复 `enforce` 后才执行删除，不应长期开着 dry-run。发布桥接进程不运行这些后台任务。

## 隐私请求 / OCPA 申诉

1. 每个工作日检查公开联系邮箱，按**收到邮件的时间**登记（身份核验、转交客户组织或补充信息不应推迟登记）。核验身份及权限，区分本服务控制的数据与客户控制的工作区内容。客户控制的请求，告知申请人如何联系客户组织并按合同协助。未核验者不交付个人数据，不以核验为由无限期延迟答复。
2. 分配一个不含个人信息的随机案件 ID，将 ID 记录到受限邮件线程；不要在登记表写入邮箱、姓名或请求明细。下例 ID 和时间均需替换：

   ```surql
   CREATE privacy_request:case_identifier SET kind = "access", jurisdiction = "oregon",
     received_at = d"2026-01-01T00:00:00Z" RETURN id, due_at;
   SELECT id, kind, original_request, due_at FROM privacy_request
     WHERE responded_at = NONE ORDER BY due_at;
   ```

   请求类型用 `access`、`correction`、`deletion`、`export`；不明司法辖区用 `unknown`。按接收起 45 天内答复，EEA/UK 或不明辖区以 28 天为内部上限，适用法律更短时另设更早提醒。不使用自动删除或自动延期。
3. 将日志 `[legal-retention] privacy.deadline` 接入经营者的告警队列：到期前 7 天开始每小时提醒，逾期标明 `overdue`。启用前登记一条模拟案件核对路由，每日用上面的查询核对未结案列表；日志或后台失效时改用每日人工追踪，不能等系统恢复。
4. 发出实际答复后，写入真实发送时间和决定（`fulfilled`、`denied`、`referred`），保存发送证据在受限邮件中：

   ```surql
   UPDATE privacy_request:case_identifier SET responded_at = time::now(), decision = "denied"
     WHERE responded_at = NONE RETURN id, responded_at;
   ```

5. 拒绝时说明具体原因，告知可直接回复 “Appeal”。收到申诉后登记新的案件并关联原拒绝记录；以收到申诉起 **45 天内**书面告知复核行动及理由。若申诉仍遭拒绝，提供可联系州总检察长的渠道（俄勒冈：[消费者隐私投诉](https://www.doj.state.or.us/consumer-protection/id-theft-data-breaches/privacy/)）。原案不重开；申诉状态及原案链接同时保留，不以行删除代替答复或申诉。

   ```surql
   CREATE privacy_request:appeal_identifier SET kind = "appeal", jurisdiction = "oregon",
     original_request = privacy_request:case_identifier,
     received_at = d"2026-01-02T00:00:00Z" RETURN id, due_at;
   ```

依据：[OCPA，ORS 646A.576](https://www.oregonlegislature.gov/bills_laws/ors/ors646A.html)、[GDPR 第 12 条](https://eur-lex.europa.eu/eli/reg/2016/679/oj)。
