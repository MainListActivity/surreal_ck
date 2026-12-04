# 同步 Paddle 商品目录

目录定义在 `paddle-catalog.ts`，定价以 [PRICING.md](../../../.scratch/pricing/PRICING.md) §2、§3 和 §6 为准。先在 sandbox 预览并验证，再切换到 production。

预付咨询与定制工时包 `consulting_hours`、年度支持 `pc_support` 和上线包 `onboarding` 应按专业服务申报（`professional-services` / `implementation-services`），但这两个税类需 Paddle 账户审批；获批前暂用 `standard`（决策 D25），获批后改回并重新同步。

从仓库根目录运行。通过进程环境提供 `PADDLE_API_KEY`，配置 `PADDLE_ENVIRONMENT=sandbox` 或 `production`（与 server、营销站一致），默认 `sandbox`。密钥需要 `product.read` 和 `price.read` 权限，使用 `--apply` 时还需要 `product.write` 和 `price.write`。

预览同步计划。

```sh
bun run --no-env-file server/scripts/billing/sync-paddle-catalog.ts
```

确认计划后，使用 `--apply` 写入并保存 ID 映射。

```sh
bun run --no-env-file server/scripts/billing/sync-paddle-catalog.ts --apply > /tmp/paddle-ids.json
```

GitHub Actions 的 **Sync Paddle catalog** 可以在 `main` 上手动运行，默认预览，使用仓库的 `ORIGIN_ENV_PADDLE_API_KEY` secret 和 `PADDLE_ENVIRONMENT` variable。

- stderr 输出每个商品与价格的计划、待确认项和额外的远端条目。已归档的已知条目会列入重新启用的计划。额外条目仅报告 ID。
- stdout 输出一个 JSON 对象。商品 `plan_code` 对应 `{ "product_id": ... }`，价格 `plan_code` 对应 `{ "product_id": ..., "price_id": ... }`。预览反映 Paddle 的当前 ID，尚未创建的 ID 为 `null`。
- 同一 `plan_code` 在各自类型中对应唯一条目。发现重复项，或价格归属与预期商品不符时，同步会在写入前退出。同步以 `custom_data.plan_code` 匹配条目，已有的其他 `custom_data` 字段随原条目保留。
- 对同一 Paddle 账户串行执行 `--apply`。写入中断后重新运行，脚本会先重新读取整个目录，再补齐剩余变更。
