# 跨库权益每小时巡检

本任务在数据库主机上每小时第 05 分钟（UTC）只读巡检，不调用产品 API、不消耗 Workers 请求、不做收敛写入。仅向公司 `ops_alert` 投递 warning，不使用 webhook、老板通知或 systemd `OnFailure`。

| 来源（NS `main`） | 内容 |
| --- | --- |
| A · `_system` | 按 workspace 当前权益指针读取状态、revision、digest、resolver、有效期和集合；不以最大 revision 代替指针。 |
| B1/B2 · `platform_content` | 对照投影、active gate 与其父投影；报告孤儿、错配、已失去权益的授权、许可证过期和无效的确认时间。合法但静置过期的确认窗口本身不告警：正常换票会重新确认。 |
| C · `_system` | 记录 `devin-meeting-ws` 当前修订号及缺少关联审计的修订号；目标缺失仅记日志。历史缺审计不是告警条件。 |
| 配额 · `_system` | active 工作区的 desired revision/digest 与 applied 不一致且 desired 已满 15 分钟；无 desired 不计。不是引擎策略 readback。 |

跨库读取不是同一快照；有候选时立即复读，只保留两次都命中的记录。日志不含正文、成员主体或凭据。公司告警只发送类别与计数，详细键在 journal。以 `entitlement-patrol:<类别>:<UTC 日期>` 去重：公司端使用原有告警键，主机仅在投递成功后记录回执。失败写 journal 并退出非零，下次可重试；未读全时不发送巡检结果。

## 安装（Tomas 在主机执行）

确认本机 SurrealDB HTTP 地址为 `127.0.0.1:8000`。分别在 `main/_system` 和 `main/platform_content` 建立数据库级 **VIEWER**；不建 namespace 级用户（会影响异地备份），定时任务也不使用 root/OWNER。以下两条由 Tomas 用 root 执行，先分别替换为不同的强密码，不把含密码的语句贴到工单或日志：

```surql
USE NS main DB _system; DEFINE USER patrol_system ON DATABASE PASSWORD "<SYSTEM_PASSWORD>" ROLES VIEWER;
USE NS main DB platform_content; DEFINE USER patrol_content ON DATABASE PASSWORD "<CONTENT_PASSWORD>" ROLES VIEWER;
```

用 root 逐库读回，只返回用户名和角色，不回显密码哈希。两库各应返回一个对应用户，角色为 `VIEWER`：

```surql
USE NS main DB _system; LET $info = (INFO FOR DB STRUCTURE); RETURN $info.users[WHERE name = "patrol_system"].{name, roles};
USE NS main DB platform_content; LET $info = (INFO FOR DB STRUCTURE); RETURN $info.users[WHERE name = "patrol_content"].{name, roles};
```

`db.env` 只需以下四项（替换密码占位符，不复制 root 配置）。脚本每次请求都以目标数据库作为认证库和查询库，两库各用自己的凭据。

```dotenv
SYSTEM_USER=patrol_system
SYSTEM_PASS=<SYSTEM_PASSWORD>
CONTENT_USER=patrol_content
CONTENT_PASS=<CONTENT_PASSWORD>
```

`ops-alert.env` 只需现有公司通道的 `OPS_ALERT_COMPANY_URL`、`OPS_ALERT_COMPANY_KEY` 及非默认时的 `OPS_ALERT_COMPANY_NS/DB/ACCESS`；不需要 webhook。两份源文件均由 root 保管，systemd 经 `LoadCredential` 交给动态用户。

```sh
install -d -o root -g root -m 0700 /etc/surreal-ck-entitlement-patrol
install -o root -g root -m 0400 "${PATROL_VIEWER_ENV:?}" /etc/surreal-ck-entitlement-patrol/db.env
install -o root -g root -m 0400 "${PATROL_COMPANY_ALERT_ENV:?}" /etc/surreal-ck-entitlement-patrol/ops-alert.env
install -o root -g root -m 0755 scripts/deploy/ops-alert/sck-ops-alert.py /usr/local/sbin/sck-ops-alert
install -o root -g root -m 0755 scripts/deploy/entitlement-patrol/sck-entitlement-patrol.py /usr/local/sbin/sck-entitlement-patrol
install -o root -g root -m 0644 scripts/deploy/entitlement-patrol/sck-entitlement-patrol.{service,timer} /etc/systemd/system/
systemctl daemon-reload
/usr/bin/python3 -I -B /usr/local/sbin/sck-entitlement-patrol \
  --db-env /etc/surreal-ck-entitlement-patrol/db.env \
  --ops-env /etc/surreal-ck-entitlement-patrol/ops-alert.env \
  --state-dir /var/lib/surreal-ck-entitlement-patrol --dry-run
```

确认 dry-run 成功并核对输出后，再启用定时任务：

```sh
systemctl enable --now sck-entitlement-patrol.timer
systemctl list-timers sck-entitlement-patrol.timer
journalctl -u sck-entitlement-patrol.service -n 20 --no-pager
```

`--dry-run` 仍只读本机数据库，不使用公司凭据或写告警/回执。暂停用 `systemctl disable --now sck-entitlement-patrol.timer`；保留 StateDirectory 中的已发回执以免同日重新启用时重复告警。

## 告警后的一次性收敛（仅由获准的主机运维执行）

收到陈旧授权或过期 gate 告警时，先做只读诊断，再判断是否需要收敛；本节不处理配额告警，也不会自动执行写入。用 root 运行以下语句，每个代码块是一条可单行提交的批次。不要用定时任务的 VIEWER 写入。

### 1. 只读诊断

将两个查询中的 `"<WORKSPACE_DB>"` 换成告警涉及的数据库名（多个时用逗号分隔）。将 `<SINCE_UTC>` 换成待排查时段的 UTC 起点，例如 `2026-12-14T12:45:00Z`。分别核对当前指针、快照历史、审计及内容层时间；`resolved_at` 是快照生成时间，不是指针切换时间。缺少审计不是未重开的充分证据。

```surql
USE NS main DB _system; LET $ws = SELECT id, db_name, status, updated_at, last_migration_at, last_migration_version, current_product_entitlement AS pointer, current_product_entitlement.revision AS revision, current_product_entitlement.digest AS digest, current_product_entitlement.effective_until AS effective_until FROM workspace WHERE db_name IN ["<WORKSPACE_DB>"]; RETURN $ws; SELECT id, workspace, revision, digest, effective_until, resolved_at FROM workspace_product_entitlement WHERE workspace IN $ws.id ORDER BY resolved_at DESC; SELECT workspace, entitlement, entitlement.revision AS revision, action, occurred_at FROM product_entitlement_audit WHERE workspace IN $ws.id AND occurred_at >= d"<SINCE_UTC>" ORDER BY occurred_at DESC;
```

```surql
USE NS main DB platform_content; LET $now = time::now(); LET $ws = ["<WORKSPACE_DB>"]; SELECT workspace_id, status, revision, revision_number, digest, confirmed_at, confirmed_until, (confirmed_until <= $now) AS confirmation_elapsed, (confirmed_at > $now OR confirmed_until <= confirmed_at OR confirmed_until > confirmed_at + 15m) AS confirmation_invalid FROM content_authorization_projection WHERE workspace_id IN $ws; SELECT id, workspace_id, status, revision, license_from, license_until, (license_until != NONE AND license_until <= $now) AS license_expired FROM content_read_gate WHERE workspace_id IN $ws ORDER BY workspace_id, id;
```

`confirmation_elapsed` 只表示确认窗口已经过去；合法窗口静置过期不关闭。仅当父投影为 active 且完整 revision 与 gate 相同，巡检才把父投影的 `confirmation_invalid` 计入该 gate 告警。确认窗口无效但权益与许可仍有效时，先查写入方及时间，不能仅凭该告警关闭，也不要手工延长窗口。查询不返回主体列表；gate 没有写入时间。

### 2. 预览并收敛

- 若现存 workspace 的状态不是 `active`，或其当前权益缺失、无内容集合、或 `effective_until` 非空且已到期，关闭该 workspace 的 active 投影和 gate。
- 若只有 gate 的 `license_until` 非空且已到期，只关闭该 active gate，不关闭父投影。两类条件重叠的 gate 只计一次。
- 这不是孤儿或 revision/digest 错配清理。工作区不存在或仅错配且许可未到期时，不由本步骤关行；单独核实，不要扩大写入范围。

在获准维护窗口内暂停权益指针变更、工作区删除和内容换票。先执行以下**全库只读预览**，核对两类计数和完整清单。若有未解释的候选，不要执行更新：

```surql
USE NS main DB _system; LET $now = time::now(); LET $revoked = SELECT VALUE db_name FROM workspace WHERE status != "active" OR current_product_entitlement.revision = NONE OR array::len(current_product_entitlement.content_collections ?? []) = 0 OR (current_product_entitlement.effective_until != NONE AND current_product_entitlement.effective_until <= $now); USE DB platform_content; LET $p = SELECT id, workspace_id, revision FROM content_authorization_projection WHERE status = "active" AND workspace_id IN $revoked; LET $g = SELECT id, workspace_id, revision, license_until FROM content_read_gate WHERE status = "active" AND (workspace_id IN $revoked OR (license_until != NONE AND license_until <= $now)); RETURN {projections_to_close: array::len($p), gates_to_close: array::len($g), projections: $p, gates: $g};
```

复核后执行以下写入。在事务内重新判定，只改 `status`，不复制预览 ID；保留返回的两份 ID 清单。若语句失败，停止并核对，不要继续按旧预览写入：

```surql
USE NS main DB _system; BEGIN TRANSACTION; LET $now = time::now(); LET $revoked = SELECT VALUE db_name FROM workspace WHERE status != "active" OR current_product_entitlement.revision = NONE OR array::len(current_product_entitlement.content_collections ?? []) = 0 OR (current_product_entitlement.effective_until != NONE AND current_product_entitlement.effective_until <= $now); USE DB platform_content; LET $p = SELECT id, workspace_id, revision FROM content_authorization_projection WHERE status = "active" AND workspace_id IN $revoked; LET $g = SELECT id, workspace_id, revision, license_until FROM content_read_gate WHERE status = "active" AND (workspace_id IN $revoked OR (license_until != NONE AND license_until <= $now)); UPDATE content_read_gate SET status = "closed" WHERE status = "active" AND id IN $g.id RETURN id; UPDATE content_authorization_projection SET status = "closed" WHERE status = "active" AND id IN $p.id RETURN id; COMMIT TRANSACTION;
```

### 3. 只读复查

再执行一次步骤 2 的**同一条预览 SQL**：两项计数应为 `0`，清单应为空。随后按安装章节重跑 `--dry-run`，确认退出码为 0，并核对 `findings` 和 `alert_keys`；若仍有其他原因的告警，回到诊断，不要为清空告警关闭仍有有效权益和许可的行。完成后恢复正常业务。

### 2026-12-14 的判据补漏

10:16 的收敛以 revision、digest 和非空集合判断权益是否匹配，并检查了 gate 的 revision；但没有检查 workspace 状态、权益 `effective_until` 或 gate 的 `license_until`。因此，revision/digest 匹配不等于授权仍有效。后续收敛判据都要检查这三项。13:16 UTC 按上述判据关闭了 1 条投影和 7 条 gate，复查为 0/0，dry-run 三类 findings 皆空。

启动时工作区迁移例程即便没有待执行迁移，也会更新 `last_migration_at` 与 `workspace.updated_at`（[`migrateAllWorkspaces`](../../server/src/db/migration-runner.ts)）。整批工作区的时间戳随重启跳变不是重新激活的证据；需核对指针、审计和投影的 `confirmed_at`，不能用 workspace 时间戳为 gate 定时。

## 离线回放

```sh
python3 -B scripts/deploy/entitlement-patrol/sck-entitlement-patrol.test.py
```

合成夹具使用 56 个工作区、29 条投影、79 条 active gate，包括 7 条错配投影、16 条孤儿投影、有效父投影下 10 条错配 gate，以及只因静置而过期的有效授权。它不是生产数据副本；按夹具应得到 23 条陈旧投影和 65 条陈旧 gate 的一条告警，收敛后零告警。另注入到期许可证、无效确认窗口和未收敛配额，覆盖独立告警、同日去重、跨日重发及发送失败重试。
