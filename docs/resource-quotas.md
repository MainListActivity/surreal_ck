# 工作区资源配额

每个工作区对应一个独立的 SurrealDB database。资源套餐和工作区的绑定保存在该
workspace database 的 `workspace_resource_quota:current`，因此不存在跨工作区的
计数或权限查询。

## 套餐

| 套餐 | 数据表 | 每张数据表字段 | 每张数据表记录 |
|---|---:|---:|---:|
| Plus | 1 | 3 | 2 |
| Pro | 2 | 6 | 4 |
| Max | 3 | 9 | 6 |

> 上表是 legacy 事件口径：字段按 `column_defs`（仅业务列，不含系统字段）
> 计数，额度值留在工作区自己的 `resource_quota_plan` 记录内。
>
> 原生配额（fork 引擎）按**物理字段**计数——每张实体表固定带
> `created_at`/`updated_at` 两个系统字段，且按 `INFO FOR QUOTA` 读回的
> 规则执行。商业套餐修订见 `_system.quota_plan_revision`；CV02 起 Max 的
> 默认供给修订为 `max_v2`（3 表 / 每张 11 物理字段 / 每张 12 记录，可容纳
> 破产债权模板包：creditors 6+2 字段、claims 9+2 字段、12 条样例记录）。
> `max_v1`（3/9/6）与 `max_v2`（3/11/12）均保持不可变留存；随后起
> Max 的默认供给修订升级为 `max_v3`（8 表 / 每张 14 物理字段 / 每张 100 记录，
> 可同时容纳破产债权模板包、会议名册与三表 AI 友好型会议归档）。P0 起 Max 默认供给
> 使用 `max_v4`（20 表 / 每表 24 物理字段 / 每表 5,000 记录）。既有工作区可经
> `subscription_upsert` 引用 `max_v4` 更新订阅快照。
>
> 试用同样依次保留不可变修订 `trial_v1`（1/3/2）、`trial_v2`（3/11/12），并
> 新增不可变修订 `trial_v3`（8 表 / 每张 14 物理字段 / 每张 100 记录，与 `max_v3`
> 物理口径相同）。运营代办和测试物料自助新开通的工作区默认使用同容量口径的
> `trial_v4`（20/24/5,000）。`quota_plan:trial` 的 `active_revision` 为 `trial_v1`。
> 显式七日 Pro 试用的容量由经批准的产品修订引用决定，价格与
> 是否启用由老板在关口决定。

套餐记录位于 `resource_quota_plan:plus`、`:pro`、`:max`。数据表创建和字段变化由
`sheet` 上的同步事件检查；记录创建和删除由每张动态实体表自己的
`resource_quota_guard` 事件计量。任一闸门失败都会回滚当前事务。

## 手工给工作区切换套餐

连接目标 workspace database 后执行：

```surql
UPDATE ONLY workspace_resource_quota:current
  SET plan = resource_quota_plan:pro
  RETURN AFTER;
```

也可以先把
[`shared/sql/manual/resource-quota/assign-plan.surql`](../shared/sql/manual/resource-quota/assign-plan.surql)
中的 `ws_replace_me` 和套餐改为目标值，再通过 HTTP `/sql` 执行（`.5` 起发行二进制
不再提供 `surreal sql` 子命令；脚本内已有 `USE NS ... DB ...`）：

```bash
curl -fsS \
  -u 'root:root' \
  -H 'content-type: text/plain' \
  -H 'accept: application/json' \
  --data-binary @shared/sql/manual/resource-quota/assign-plan.surql \
  http://127.0.0.1:8000/sql
```

返回数组中每条语句的 `status` 都应为 `OK`。

配额控制属于平台控制面操作，生产环境不要向工作区用户暴露 root 凭证。

## 信任边界

当前架构让工作区管理员通过 `admin` access 获得 SurrealDB `Owner`，以便浏览器直连
执行字段 DDL。`Owner` 可以绕过记录权限、修改套餐或移除事件，因此这里的事件保证
应用正常创建路径在并发下不超额，但不是面对恶意工作区管理员的不可篡改计费边界。
若产品需要强制计费隔离，必须先调整身份架构：不再向租户会话授予 `Owner`，并把所有
结构变更收口到可信控制面；这会改变当前“管理员浏览器直连 DDL”的 ADR，不能只靠本
增量解决。

## 手工修改某个工作区的套餐额度

套餐记录保存在各 workspace database 内，因此下面的修改只影响目标工作区。把 Plus
的数据表上限从 1 改为 2：

```surql
UPDATE ONLY resource_quota_plan:plus
  SET max_sheets = 2
  RETURN AFTER;
```

可直接编辑并执行
[`shared/sql/manual/resource-quota/update-plus.surql`](../shared/sql/manual/resource-quota/update-plus.surql)。
使用 Plus 的工作区会在该语句提交后立即获得第二张数据表额度，不需要重建事件或重启服务。

## 查看有效配额和用量

```surql
SELECT
  plan.key AS plan,
  plan.max_sheets AS max_sheets,
  plan.max_fields_per_sheet AS max_fields_per_sheet,
  plan.max_records_per_sheet AS max_records_per_sheet,
  sheet_count
FROM ONLY workspace_resource_quota:current;

SELECT sheet, record_count
FROM sheet_resource_usage
ORDER BY sheet;
```

## 本地验证

测试会使用本机 `surreal` 二进制启动独立的 RocksDB 临时实例，不会接触开发数据；
查询走 SurrealDB SDK `/rpc`，不依赖已从 `.5` 发行二进制移除的 `sql` 子命令：

```bash
pnpm run test:quota:local
```

若已有测试实例，可以复用：

```bash
LOCAL_SURREAL_URL=ws://127.0.0.1:8000 pnpm run test:quota:local
```

测试覆盖 Plus / Pro / Max 的数据表、字段和记录临界值，并验证把 Plus 从 1 张改成
2 张后第二张数据表可以立即创建。
