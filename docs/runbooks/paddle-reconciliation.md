# Paddle 对账运维手册

对账比对 Paddle 通知日志（7 天窗）与 `_system.billing_event` 的入库记录，以及权益指针与订阅快照的一致性。漂移写入公司 `ops_alert`；对账本身**只读**，不改任何业务数据。

## 自动扫描

服务启动时扫描一次，此后每 6 小时一轮（需 `PADDLE_ENVIRONMENT` + `PADDLE_API_KEY` 齐备，selfHosted/test 环境不启动）。扫描无仪表接口，存活只能靠告警或日志佐证。

## 手动对账端点

```
POST /api/ops/paddle-reconciliation/run
Authorization: Bearer <平台运营 token>
```

- **所需能力**：`reconcile.audit`（平台运营能力，由平台运营身份持有）。
- **授予方式**：截至 2026-12-15，尚无运营身份持有该能力。由老板确定负责对账的运营身份（候选为公司侧 incident 角色）后，在 `_system` 平台控制面为该身份授予 `reconcile.audit`；不要为了测试临时授予 QA 账号，也不要用老板个人账号执行。
- **限频**：每环境 10 分钟一次。超限返回 `429 paddle-reconciliation-rate-limited` 与 `Retry-After` 头；限频是进程内存态，服务重启后重置。
- **未配置**（缺 `PADDLE_ENVIRONMENT` 或 `PADDLE_API_KEY`）：`503 paddle-reconciliation-not-configured`。
- **响应**：恒 `200`（扫描本身执行了的话），`ok` 字段表示结果；两侧各自独立报告：

```json
{
  "ok": true,
  "notifications": { "status": "ok", "missing": [], "alerted": false },
  "entitlements": { "status": "ok", "stale": 0, "alerted": false },
  "durationMs": 0
}
```

单侧扫描失败时该侧为 `{ "status": "failed", "reason": ..., "alerted": true }` 并另发失败告警，`ok` 为 `false`——**失败绝不报成零漂移**。`missing` 每项含 `event_id` / `notification_id`，后者用于 replay。

## 漂移处置

1. `critical` 告警 key `paddle-reconciliation:missing-events:<env>`：用告警 detail 里的 `notification_id` 在 Paddle 对该通知执行 replay。replay 产生**新 notification_id、原 event_id**——对账按 `event_id` 匹配，replay 后入库即修复，下一次扫描零漂移。
2. replay 重入库的事件受 `occurred_at` 单调守卫约束，不会把权益回写到旧状态；重复 replay 幂等。
3. 权益指针漂移（`paddle-reconciliation:stale-entitlements`）：先查该工作区订阅快照与投影日志，不要直接改指针。
