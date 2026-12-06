# 工作簿绑定配额：只读存量盘点

本手册只统计，不修改绑定、客户数据、配额策略或用量账本。建议先在生产快照的隔离副本上执行；如需查在线库，由获授权的运营人员逐库执行，先检查结果规模再查记录数。不要把表名、工作簿 ID 或明细贴到公共渠道。表名不存在、策略无法读取或结果形状不符时单独报告，不把未知计为零。

## 1. 取工作区清单

在平台命名空间的 `_system` 数据库执行，保留 `db_name` 作为逐库盘点的键：

```surql
SELECT slug, db_name, status FROM workspace ORDER BY db_name;
```

以下操作均在清单中对应的工作区数据库执行。预配未完成、已停用或缺少预期 schema 的库记为未盘点并附原因。

## 2. 列出绑定并核对策略

```surql
SELECT id, workbook, table_name FROM sheet ORDER BY table_name;
SELECT id, attendance_sheet, vote_sheet, ballot_sheet FROM roster_meeting;
```

另执行 `INFO FOR QUOTA ON DATABASE <db_name> STRUCTURE;`（以清单中的实际数据库标识符替换 `<db_name>`）。查看 `policy.rules` 与 `usage.tables`；不能用产品套餐名代替实际部署策略，也不要用桶的总用量推算绑定数。

- **纳入实体额度**：`ent_` 是标准实体表命名；核对实际表规则。对非 `ent_` 表也要核对每条 `resource: table` 的 exact/regex 规则；表会计入所有匹配的表桶。商用 `.*` unlimited 兜底不算覆盖。另记录实际生效的字段/记录规则（`usage.tables` 的 `field`、`record`）；仅有字段或记录限额不代表已计入实体表桶。遇到自定义 unlimited 规则，单列复核，不把它当作有限额度。`ent_` 名称但无实体规则也单列为策略异常。
- **系统流程候选**：将 `roster_meeting` 的归档字段与 `sheet.id` 对照，核对创建来源。另核查固定债权导入表 `creditor_roster`、`enterprise_ledger` 是否由债权流程创建绑定。`ent_arch_` 或 `mtg_arch_` 前缀、会议引用和固定表名都不是可信来源证明；来源不明的保留在待复核清单，不直接排除。
- **待处理存量**：未纳入实体额度、也未证实由系统流程绑定的行。按数据库分别报告绑定数（不同 `sheet.id`）、受影响工作簿数（不同 `workbook`）、物理表数（不同 `table_name`），并另报待复核及缺表数。若某库无有效策略或账本不可信，标记为未知，先核对目录与策略，不用账本数值代替物理统计。

规则来源见 `shared/src/native-quota/plan-rules.ts`；固定债权表定义见 `shared/sql/workspace-template/050-claims-reconciliation.surql`，绑定写入见 `web/src/lib/claims-excel-import.ts` 和 `web/src/lib/claims-multidim-sync.ts`。

## 3. 核对物理规模

对每个待处理物理表只查一次。先按 `INFO FOR DATABASE STRUCTURE;` 核对目录；下面用 `example_table` 示意，只替换为目录中存在且已正确引用的标识符，不直接拼接 `sheet.table_name`。记录计数在大表上可能昂贵；在快照上执行或先由运营确认查询成本。

```surql
INFO FOR TABLE example_table STRUCTURE;
SELECT count() AS records FROM example_table GROUP ALL;
```

字段数取结构结果的 `fields` 条目数，关系表不计隐式 `in`、`out`（与 `server/src/quota-migration/scanner.ts` 同口径）。这是定义字段数，不是从无模式记录中推断的键数量。已确认存在但计数无分组结果的空表记 0；缺表、超时或错误记未知。每个工作区汇总字段、记录时按物理表去重，同时保留逐表结果供复核。
