# 自部署客户拉取式升级代理

适用于由 02 部署器安装、已经交付的付费 Linux 实例。客户管理员在主机上安装代理，并在原交付向导登记。代理通过出站 HTTPS 访问订单控制面和签名发布源。升级继续使用原有的 HTTPS 镜像仓库、备份桶和托管 IdP。每个维护预约只绑定一种通道。拉取式预约无需交付公钥、临时 22 端口规则或交付人员的主机账号。

## 客户主机启用

1. 将经过交付方核验的代理版本和运行依赖放在 `/opt/surreal-ck-pull-upgrade/current`，目录结构沿用本仓库。备齐 Bun、Compose、jq、OpenSSL、rclone、Python 3 和标准主机工具。执行器沿用已安装的 Docker 或 Podman。EL9 启用 `podman.socket`，保留 firewalld 和 SELinux enforcing。参考单元使用 `/usr/local/bin/bun`。需要登录的镜像以签名归档交付，或使用客户已配置的 HTTPS 镜像站。系统服务加载独立的轮询和执行凭证。轮询账户无法访问容器运行时 socket 和应用状态目录。它通过本地 Unix socket 唤醒执行器，执行器独立领取租约、检查许可并切换容器。 [systemd.socket](https://www.freedesktop.org/software/systemd/man/latest/systemd.socket.html) [systemd.exec](https://manpages.ubuntu.com/manpages/jammy/man5/systemd.exec.5.html)
2. 在客户主机以 root 准备账户和配置目录。配置与程序只有 root 可写。应用安装目录应是 02 创建的 `/var/lib/surreal-ck-byoc`。参考命令用于初次配置。

   ```sh
   useradd --system --no-create-home --shell /usr/sbin/nologin --user-group sck-pull-upgrade
   install -d -m 0750 -o root -g sck-pull-upgrade /etc/surreal-ck-pull-upgrade
   ```

3. 将签名发布公钥的 SPKI PEM 和下列设置分别安装为 `release-key.pem`、`agent.json`，所有者为 root，组为 `sck-pull-upgrade`，权限为 `0640`。通过已有交付渠道核对发布公钥。已安装版本若没有保存发布序号，`baselineSequence` 填入安装记录对应的序号。首批尚未编号的安装用 0，并由目标的签名 `upgrade.from` 绑定原始 Server 与 SurrealDB 镜像。若已保存序号，执行器取两者中的较大值。

   ```json
   {
     "orderId": "txn_000000000000000000000000ab",
     "controlOrigin": "https://delivery.example.com",
     "releaseSource": "https://releases.example.com/self-host/",
     "baselineSequence": 12,
     "backupDestination": "customer:backup-bucket/sck",
     "tls": "public"
   }
   ```

   `backupDestination` 和 `tls` 使用当前安装的值。主机已有的签名许可证继续用于校验目标版本的发布日期。续费后若需更新许可，请通过已有客户交付渠道安装已签发的续费许可。 [许可证签发与续费](self-host-license-issuance.md)

4. 在客户主机以 root 生成两份独立凭证。命令只写入受限文件。将 `fingerprint` 命令输出的两个 SHA-256 指纹粘贴到交付卡片的「代理指纹」并启用代理。该命令先输出执行指纹，再输出轮询指纹。

   ```sh
   (
     umask 077
     set -C
     openssl rand -hex 32 > /etc/surreal-ck-pull-upgrade/agent-token
     openssl rand -hex 32 > /etc/surreal-ck-pull-upgrade/poll-token
   )
   cd /opt/surreal-ck-pull-upgrade/current
   /usr/local/bin/bun --no-env-file run deployer/src/pull-agent-cli.ts fingerprint
   ```

5. 在客户主机安装并启动参考单元。之后在向导核对代理心跳。

   ```sh
   cd /opt/surreal-ck-pull-upgrade/current
   install -o root -g root -m 0644 deployer/systemd/sck-pull-upgrade* /etc/systemd/system/
   systemctl daemon-reload
   systemctl enable --now sck-pull-upgrade.target
   ```

## 签名发布与客户预约

1. 用既有 Ed25519 发布签名体系签署完整目标清单。沿用 `upgrade`、镜像 OCI 清单摘要、实际镜像 ID、静态包摘要和 fork 回执。新增签名字段 `pull.sequence` 和 `pull.expiresAt`。发布序号为严格递增正整数，跨 SSH 和拉取版本共用。有效期为 UTC 秒级时间并覆盖计划中的维护窗口。清单一经签发按字节寻址，续期须重新签名并发布新预约。首次给缺少 `064-delivery-pull-agent.surql` 的安装应用该迁移时，将 `upgrade.migration` 标为 `schema`。

   ```json
   {
     "pull": {
       "sequence": 13,
       "expiresAt": "2026-12-31T12:00:00Z"
     }
   }
   ```

2. 将 `release.json`、`web.tar.gz` 和计划列出的镜像归档放在同一 HTTPS 目录。目录名为已签名 `release.json` 文件的 SHA-256 十六进制值。镜像归档按 `server.tar` 等固定名称提供。其他镜像从清单绑定的 HTTPS 仓库或镜像站按 digest 拉取。发布源使用可验证的 TLS 证书，并从该目录直接返回内容。控制面凭证只发送给配置中的控制面地址。
3. 交付方运行 `upgrade --prepare --pull`，用已签名的本地发布包和目标订单创建预约。发生响应丢失时，以相同 `--upgrade-id` 和输入重试。客户从原订单向导选择「预约升级」和维护窗口。控制面与主机分别核对窗口。请预留下载、冷快照、验收与回滚所需时间，并在预约时安排客户管理员通过向导的验收链接重新登录。 [部署器命令](../../deployer/README.md#拉取式升级代理)

## 停用、断网与恢复

- 客户可在主机运行 `systemctl disable --now sck-pull-upgrade.target`，停止轮询和本地执行入口。向导的「停用代理」会立即撤销两个凭证，阻止新的领取。已进入切换的执行器会在维护窗口内完成验收或恢复；此时停止新工作，保留本机报告。
- 发布源或控制面暂时断开时，代理继续重试。只在原窗口有效期间开始切换。已有结果写入主机私有状态目录，控制面恢复后可重领同一预约并补交。若网络仍断开或代理随后停用，客户可在主机查看 `/var/lib/surreal-ck-byoc/upgrades/<预约 ID>/pull-report.json`。中断后无法确认是否切换时，先核对本机回执及活动标记。
- 无迁移版本验收失败时切回原镜像。涉及 schema 或数据格式迁移，或无法确认主机状态时，按签名发布手册和备份回执核对匹配的快照及版本，再登记人工恢复确认。冷快照若包含 `release-sequence`，匹配恢复时同时恢复该文件。 [维护窗口升级与恢复](self-host-maintenance-upgrade.md#失败与匹配恢复)

## 离线验证

`pnpm --filter deployer delivery:dry-run` 使用公司 fork 的本地内存数据库、假客户主机和假发布源验证真实订单接口。Linux 测试另用合成发布签名、测试许可证和隔离目录执行主机升级脚本，以 Docker、备份桶和健康探针的夹具模拟切换与故障。真实客户主机的 Docker、对象存储、IdP 和 systemd 运行状态须由交付时验收。
