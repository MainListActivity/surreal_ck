# 工作区开通补偿受阻

公司 `ops_alert` 提示「补偿无法核实归属」或「测试物料开通补偿受阻」时，自动流程会保留无法安全删除的资源。告警只发到公司运维，不发老板频道。不要仅凭 slug、邮箱，或仅凭物理库存在就认领或清理。

1. **先只读定位。** 从告警/同一轮 origin journal 取 slug、阶段和原因；在 `_system` 核对 `workspace` 的 ID、`provisioning_operation`、`owner_subject`、阶段、执行租约，以及对应的邀请或 Pro Trial claim/job。确认租约已过期、没有其他执行在跑，且不是 `active/completed`。查看 `workspace_provisioning_compensation`，确认有没有已落账的补偿；不要记录激活 URL、撤销凭证或客户联系方式。
2. **交叉核验持有者。** 将物理库的 ID 和注释与 `provisioning_database_id`、`provisioning_database_marker` 对照；核对 `user_workspace_index` 有没有非 owner 成员。测试物料还需核对同一条邀请记录的 `idp_user_id` 与测试主体归属、保护标记和撤销凭证是否存在。邮箱相同或 slug 相同不等于同一主体或操作。
3. **无法确认时保留原状。** ID/标记不符、存在外部成员、账号不匹配或缺撤销凭证时，不执行 `REMOVE DATABASE`、不删成员、不撤销账号、不清除阻塞标记。把核验结果、operation、资源 ID 和原因交给公司运维，由工作区或身份系统负责人确认归属和保留要求。
4. **仅在确认归属并获准后处理。** 修正已核实的归属信息或按批准的补偿方案处理，再由后台在原租约和物理库栅栏下补偿；对已明确授权的测试物料，只用原 agent 的 `test_kit_purge` 和明确的 subject。真用户的 IdP 身份不能使用测试物料 purge；由运营核对账号和交付后再走原邀请或试用任务的重试入口。
5. **关闭事件前复查。** 记录审批、原 operation、复查结果和时间。核对补偿审计、workspace 索引与物理库一致；测试物料另核对原邀请的 `test_kit_purged_at`。对保留的真实工作区记录归属和保留理由，不把人工处理中的资源报为已清。
