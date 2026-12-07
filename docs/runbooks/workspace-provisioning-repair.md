# 升级前未完成的工作区开通

发布 070 前，先确认 #496 的 069 已合入并进入同一个发布制品（或更早制品）。
`_system_schema_version` 只记录最高版本；先部署 070 会使后补的 069 被跳过。

从旧版本升级时，工作区开通不会凭 owner/slug 认领物理库。原请求返回
`workspace-provisioning-repair-required`（运营邀请前缀为 `invite-provisioning-`）时，
请勿继续盲目提交，也不要补写归属标记或删除物理库。

1. 在已授权维护窗口暂停开通并排空旧执行。对待核验主体暂停测试物料 status/purge、测试主体 DELETE 及自动清理任务，
   直至完成核验与隔离；不要只冻结 workspace 删库，否则主体清理仍可能摘索引和删除计费资料。
   以只读查询登记待核验记录：

   ```surql
   SELECT id, slug, db_name, owner_subject, status, provisioning_stage
   FROM workspace
   WHERE status INSIDE ["provisioning", "provisioning_error"]
     AND provisioning_operation = NONE;
   ```

2. 核对邀请或试用申请、库目录及其审计、成员索引和商业交付记录。若存在成员、
   产品权益、内容授权、额度或用户数据，或物理库归属不明，保留记录和库，
   由支持与计费运营逐案处置；不要重开或把原库标记成新执行所有。
3. 仅当确认是未交付且无依赖的预留，可隔离旧短名后重提原请求。先备份，
   把下列绑定替换成核验过的记录 ID、原短名、物理库名、owner 和未使用的隔离短名。
   必须恰好更新一行；否则停止并复核。该操作不删库、记录或审计，也不激活旧工作区。
   对升级前的 managed Test Kit 邀请，**不要单独执行以下 UPDATE**，应使用后面的专用事务。

   ```surql
   UPDATE $workspace SET slug = $quarantine
   WHERE slug = $original AND db_name = $database AND owner_subject = $owner
     AND status INSIDE ["provisioning", "provisioning_error"]
     AND provisioning_stage = "reserved" AND provisioning_operation = NONE
   RETURN AFTER;
   ```

   对旧 managed Test Kit 邀请，先从邀请审计、IdP 和工作区/库目录核对操作人、原键、持久化 IdP ID、
   原短名与物理库确实属于同一次未交付开通，不以邮箱或短名单独作证。执行
   [旧 Test Kit 邀请审批事务](approve-legacy-test-kit-repair.surql)，绑定 `$invite`、`$workspace`
   为真实记录 ID，另绑定 `$key`、`$operator`、`$user`、`$database`、`$original`、
   `$current` 和 `$quarantine`。旧 `invite-interrupted` 若已隔离，只有审计或备份能证明
   同一记录原短名时才可令 `$current = $quarantine`。缺少持久化 IdP ID、撤销凭证，或原授权配置
   与当前 Test Kit 开通配置不一致时，停止并逐案处理。事务会同时隔离短名和记录批准，不改原请求摘要、
   不恢复已丢失的链接，也不认领旧库。若老 reaper 已清除链接，完成后由授权人员走正常身份恢复流程。

4. 恢复流量，以原幂等键重投；核对新工作区使用新物理库，且旧库及审计仍在。
   试用仍须符合原认领和有效期，不为重投改写期限或审批记录。
