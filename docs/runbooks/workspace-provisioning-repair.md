# 升级前未完成的工作区开通

发布 070 前，先确认 #496 的 069 已合入并进入同一个发布制品（或更早制品）。
`_system_schema_version` 只记录最高版本；先部署 070 会使后补的 069 被跳过。

从旧版本升级时，工作区开通不会凭 owner/slug 认领物理库。原请求返回
`workspace-provisioning-repair-required`（运营邀请前缀为 `invite-provisioning-`）时，
请勿继续盲目提交，也不要补写归属标记或删除物理库。

1. 在已授权维护窗口暂停开通并排空旧执行，以只读查询登记待核验记录：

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

   ```surql
   UPDATE $workspace SET slug = $quarantine
   WHERE slug = $original AND db_name = $database AND owner_subject = $owner
     AND status INSIDE ["provisioning", "provisioning_error"]
     AND provisioning_stage = "reserved" AND provisioning_operation = NONE
   RETURN AFTER;
   ```

4. 恢复流量，以原幂等键重投；核对新工作区使用新物理库，且旧库及审计仍在。
   试用仍须符合原认领和有效期，不为重投改写期限或审批记录。
