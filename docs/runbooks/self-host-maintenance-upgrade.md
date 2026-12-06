# 自部署客户维护窗口升级与恢复

适用于 02 部署器安装、由交付服务持有已完成付费订单的客户实例。窗口由客户选择并确认。使用交付服务的独立状态目录和固定 IPv4 出口。客户须保留自己的主机和云控制台通道，并用独立的备份解密私钥保管恢复能力。交付期间沿用客户的备份桶、托管 IdP 租户和许可 ID。 [自部署包 ADR](../adr/self-host-bundle.md#5-安装镜像备份和接管)

本手册的预约与撤权步骤适用于 SSH 通道。拉取式代理使用同一套主机验收和匹配恢复流程。 [拉取式升级代理手册](self-host-pull-upgrade-agent.md)

## 准备并发布预约

1. 核对客户当前运行的 Server 和 SurrealDB fork 镜像配置 digest。用 02 发布包格式为目标构建填写既有的镜像描述、原生配额发布回执、Web 摘要、应用与信令域名、OIDC 配置和许可证公钥。在签名前扩展以下元数据。

   ```json
   {
     "upgrade": {
       "name": "2026.12.2",
       "publishedAt": "2026-12-05",
       "migration": "schema",
       "from": {
         "server": "sha256:<旧 Server 镜像配置 digest>",
         "surrealdb": "sha256:<旧 SurrealDB 镜像配置 digest>"
       },
       "recoveryGuide": "https://releases.example.com/2026.12.2/self-host-recovery"
     }
   }
   ```

   `publishedAt` 为目标版本的 UTC 发布日期，许可证的截止日包含当日。迁移分类针对 `from` 指定的源镜像组合，从较旧版本跳过任何 schema 或数据格式变化时也须标记迁移。将首次包含 `063-delivery-upgrade.surql` 的版本应用到缺少该迁移的安装时，填写 `schema`。无迁移填 `none`。存储格式迁移填 `data-format`，发布手册须说明该构建如何完成迁移与恢复。带迁移的路径必须给出对应恢复手册链接。目标的 Web 与 Server 均须包含管理员登录验收功能。

2. 核对可信发布公钥，准备升级计划。 `bundleDirectory` 相对于计划文件。 `backupDestination` 沿用已安装的 02 定时备份目标。 `tls` 沿用已部署的 Caddy 模式。已签名且校验过的镜像归档写入 `archiveImages`，其他镜像按签名清单的仓库或镜像站和 digest 拉取。

   ```json
   {
     "orderId": "txn_000000000000000000000000ab",
     "bundleDirectory": "./bundle",
     "backupDestination": "customer:backup-bucket/sck",
     "tls": "public",
     "archiveImages": ["server"]
   }
   ```

3. 核对原订单和客户当前主机，通过独立渠道确认该主机的 SSH 公钥，使用 `upgrade --prepare` 发布预约。命令见[部署器说明](../../deployer/README.md#客户维护窗口升级)。保存返回的预约 ID。因响应丢失需要重发时，使用同一 `--upgrade-id` 和同一份输入。用户已确认的维护窗口和发布摘要无法被另一个目标替换。

4. 客户在原订单向导确认开始、结束时间，并通过自己的运维通道下载和运行临时授权脚本。脚本需要 systemd 和 OpenSSH，SSH 用户须具备 02 的非交互 sudo。Ubuntu 22.04 / 24.04 和 Debian 12 使用 iptables。RHEL 9、Rocky Linux 9 和 AlmaLinux 9 使用 firewalld 的源地址规则。EL9 在已配置的 zone 持久保留交付出口的 TCP 22 拒绝规则，到点才添加优先级更高的临时放行，到期自动失效。公钥同时受来源和到期时间限制，禁止转发。客户云防火墙须使用相同窗口，并安排撤销。客户完成授权后在向导确认预约。 [firewalld 规则说明](https://firewalld.org/documentation/man-pages/firewall-cmd.html)

## 执行和验收

1. 常驻服务或 `upgrade --order` 只在已确认的窗口内领取升级。主机再次核对窗口、临时授权、原订单和现有镜像。升级阶段为故障切回与撤权预留约七分钟，剩余时间不足时停止切换。先传输和校验静态包及归档镜像，核对 registry 或归档装载后的实际镜像。
2. 主机停 Server 和数据库，持有定时备份使用的锁。冷快照覆盖 RocksDB、配置、许可证、持久存证和当前 Web 文件。核对 RocksDB manifest 和 tar 内容，用客户证书加密，上传到原备份目标并全量回读核对 SHA-256。报告记录对象名、摘要和验证时间。客户独立保管主机密钥与解密私钥，附件等外部存储按客户原有备份计划保管。
3. 交付服务切换镜像及 Web 文件，核对 HTTPS、数据库就绪、实际容器镜像和 Web 首页。客户从向导打开登录验收页，以该实例的工作区管理员身份重新登录。实例通过可信 IdP 校验新令牌，核对管理员默认工作区，并使用该令牌建立 SurrealDB 管理员会话。验收结果只回写客户主机的短期回执。
4. 核对向导中的升级结果与撤权回执。交付服务先移除本预约公钥，再关闭对其出口的新 TCP 22 连接并回读规则，随后销毁本地 agent 身份和加密 SSH 文件。成功、拒绝、自动切回和待人工恢复都会尝试收尾。连接中断时，主机的持久 systemd 定时任务在窗口结束时执行同样的撤权。报告显示「待核对」时，由客户通过原运维通道检查对应的 `sck-upgrade-access-<预约 ID>.service`，核对开户账号的 `authorized_keys` 和防火墙，并关闭云侧临时规则。主机规则仅针对交付出口，云侧白名单仍需遵循客户设置的到期与撤销安排。
   EL9 的临时规则在重载 firewalld 或重启后会随运行时配置清除。若窗口仍有效且预约尚未关闭，客户可在原运维通道重跑同一授权命令恢复原窗口内的放行。为使规则可回读，维护窗口内保持既有 zone 和规则优先级。 [firewalld 运行时与永久配置](https://firewalld.org/documentation/configuration/runtime-versus-permanent.html)
5. 私有 JSON 报告和脱敏审计存放于 `$DELIVERY_STATE_DIR/upgrades/<预约 ID>/orders/<订单号>/`。主机的结果、备份确认证据和旧配置保留在 `/var/lib/surreal-ck-byoc/upgrades/<预约 ID>/`。密钥、登录令牌、数据库数据及激活链接不进入交付报告。

## 失败与匹配恢复

- **无迁移**。切换后验收失败时，部署器在窗口内恢复保存的 Compose、镜像、Web 和许可证文件，用原数据卷重新启动并重新检查。结果为「已切回原版本」且撤权回执齐全时结束。切回失败或断线后无法证明主机状态时进入人工核对。
- **涉及 schema 或数据格式迁移**。切换后的任何失败进入「等待人工确认恢复」。保持故障现场和快照，停止业务写入，记录主机实际运行的镜像和数据目录。仅按签名清单内该目标路径的恢复手册执行恢复。将报告中的 `sck-upgrade-<预约 ID>.tar.cms` 拉到客户控制的恢复目录，先用报告 SHA-256 校验，再用客户保管的匹配证书及私钥解密。核对快照内 `image-ids.json` 与报告的 `previousImages` 以及发布手册指定的源版本。将快照恢复到隔离目录，与旧版匹配镜像及客户保管的原密钥一起验证健康和管理员登录。确认后才在客户另行批准的维护窗口恢复服务，保留失败版本的数据目录供核对。旧镜像不能连接已迁移的数据目录。
- **主机状态未确认**。核对主机回执、活动标记、运行容器和备份对象。确认未发生变更或按上面的匹配恢复流程验收后，清除指向本预约 ID 的 `upgrade-active` 标记。运营通过控制面确认对应预约的人工恢复结果。存在升级快照回执时须提供匹配摘要，有疑问先核对备份和主机状态。

```sh
pnpm --filter deployer upgrade --order "$order_id" \
  --confirm-recovery "$upgrade_id" --backup-digest "$verified_backup_digest"
```

该命令只登记人工确认。恢复实际由客户与获批执行人员按发布手册操作。后续升级需要新的预约。SSH 通道须重新授予临时访问。
