# 一键交付沙箱干跑

从仓库根目录执行。需要已安装 workspace 依赖、Bun、OpenSSH 的 `ssh-agent` / `ssh-add`，以及公司 SurrealDB fork（见 [Quality gate 固定版本和校验和](../../.github/workflows/quality-gate.yml)）。不需要真实云账户、Paddle API、OpenTofu、Docker 或远端 SSH 主机。

```bash
export SURREAL_BINARY=/absolute/path/to/surreal
pnpm --filter deployer delivery:dry-run
```

如果公司 fork 的 `surreal` 已在 `PATH`，可以省略 `SURREAL_BINARY`。命令只启动回环地址的沙箱服务与内存数据库，以及一个独立的本地 SSH agent；退出时清理这些进程和临时状态。

命令每行输出一个 JSON 事件，退出码非零表示检查点、终态或清理检查失败。预期两条轨迹：

| 场景 | 预期 |
| --- | --- |
| `success` | 签名沙箱付款 → `paid` → 选 AWS、加密上传夹具授权 → `preflight` / `plan_ready` → 确认计划 → `provisioning` → `deploying` → `handover` → `completed`。真实签发器凭订单付款签发许可证，进程内假主机验证安装脚本带入本单许可证；交接先撤销订单 SSH 公钥，再关闭临时端口 22，擦除 agent 身份和交付凭证。 |
| `rhel` | 同一套订单阶段在 Rocky Linux 9 假主机完成。核对 EL9 预检结果、Podman 和 firewalld 准备、SELinux 卷配置、许可证与交接回执。 |
| `rollback` | 同样走到 `deploying`，假主机在安装步骤注入错误，触发 `failed` → 请求 `rolling_back` → `rolled_back`；本单资源为零，旁路资源仍在，凭证和本地 SSH 身份已移除。 |

`lease` 和 `checkpoint` 分别展示控制面租约及其结果；`ssh` 展示部署检查点、命令结果及许可证验签结果，不输出密钥、凭证或激活链接。云资源与远端主机均为夹具，不能替代真实云开通、宿主机脚本或备份恢复验收。

Quality gate 使用同一演示命令执行集成断言。本地单独复跑：

```bash
RUN_DELIVERY_DRY_RUN=1 pnpm --filter deployer exec bun --no-env-file test acceptance/delivery-dry-run.integration.test.ts
```
