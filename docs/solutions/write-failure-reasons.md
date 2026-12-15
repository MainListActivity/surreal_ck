# 编辑与导入失败说明
此变更覆盖工作簿的新增/重命名、首页 CSV/XLSX 新建、数据表里的保存、粘贴、删除、已有表导入、结构命令，以及经活动表运行时执行的记录提案。它不改授权、配额、重试、数据库或领域专用界面（会议、支付、债权流程、设置等）。

| 来源 | 识别依据 | 顶栏引导 |
| --- | --- | --- |
| 实体表容量预检和原生配额 | 客户可见 `CapacityGap`；fork `Quota.details` 的 `quota_exceeded`、`quota_conflict`、`quota_policy_changed`、账本或策略异常 | 行上限只显示有权限读取的有效数值；用量规则变化建议刷新，账本不可核对时不鼓励重复提交 |
| 存量旧配额事件 | `resource_quota_guard` 的 `quota-records-exceeded`、`quota-fields-exceeded`、`quota-sheets-exceeded` | 提示对应资源超限；旧错误不带权威数值，不猜上限 |
| 权限或已失效会话 | `NotAllowed`（含 `Auth.SessionExpired` 等），以及编辑器已知的 IAM 旧文案；participant 添加字段入口在发 DDL 前直接停止 | 区分管理员专属结构和一般数据写入；会话已失效时重新登录后先查回结果 |
| #945 同一单元格竞争 | 条件更新返回空，运行时重读原记录，比对编辑开始时字段值，输出带独立冲突信息的 `conflict`；引擎事务竞争是 `Query.TransactionConflict` | 前者使用现有的保留/覆盖面板；后者刷新核对，不推断某人为冲突方 |
| 断线、超时和未确认提交 | SDK `CallTerminatedError`、`ConnectionUnavailableError`、`Connection`、`Query.TimedOut`；CSV 原工作簿查回中或回包仍未知 | 只有正在执行原事务查回才写「正在核对」。普通断线仅说明未确认并提醒先核查，不承诺自动重试或提交失败 |
| 字段校验、资源不存在和维护 | 客户端类型/格式/必填校验、fork `Validation`（含少数旧版 schema 文案）、`NotFound`、工作区本地 `workspace-read-only` 写闸 | 检查格式、核对记录与权限，或等工作区解除暂停 |
| 其它 | 未识别的失败统一保守分类 | 刷新先核对结果，复现时联系支持 |

顶栏只接受枚举与已授权的安全整数，不呈现服务器错误原文、记录/表/规则 ID、字段原值或成员信息。排序队列只负责排序，不重复抛出调用方已处理的拒绝。详细冲突面板仍保留现有核对上下文。无数据库迁移，回退为正常门禁反转本次前端改动。
