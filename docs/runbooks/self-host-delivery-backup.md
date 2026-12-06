# 交付服务异地备份与恢复演练

交付状态每天备份一份，目标恢复点间隔不超过 24 小时。备份沿用 [SurrealDB 异地通道](surrealdb-offsite-backup.md) 的私有 R2、rclone 和 X.509 公钥加密。gzip 归档经管道进入 OpenSSL CMS AES-256-GCM，备份主机的工作目录仅暂存密文。异地对象上传后完整回读并核对 SHA-256。

## 备份范围

| 路径 | 恢复用途 |
| --- | --- |
| `license-signing-key.pem`、`licenses/<license_id>/<updates_until>.json` | 签发私钥和所有已发布的许可证版本 |
| `orders/<txn>/` 下白名单内的开通、安装、撤权回执和审计 | 保持订单检查点、主机公钥和资源标识 |
| `orders/<txn>/tofu.key`、`orders/<txn>/tofu/terraform.tfstate` 及其 `.backup` | 保留加密的基础设施状态和本地解密材料 |
| `<txn>/ma-hono-identity.json` 及 `ma-hono-*.done` 检查点 | 复用已创建的订单 IdP 身份。这些文件含本单交接凭证，同样受密文归档保护 |
| `upgrades/<预约 ID>/orders/<txn>/` 下白名单内的预约输入、主机公钥和执行回执 | 核对已确认预约及恢复进度 |

客户云凭证 `credentials/`、`tmp/`、`.bun/`、`inputs/`、SSH 私钥及其临时加密副本、激活链接副本、OpenTofu 计划、锁和缓存均排除。脚本只遍历[白名单](../../scripts/deploy/delivery-state-backup.py)，逐项检查执行用户所有权以及目录 `0700`、文件 `0600`。文件变化或链接导致本次备份失败。签发后首次备份应在成功回执中看到 `licenses` 至少为 1。

## 主机安装清单

以下步骤由有权限的运维人员在获批后执行。先准备配置，再启用定时器。

1. 准备 Python 3.10+、支持 CMS AES-GCM 的 OpenSSL、rclone 和支持 `LoadCredential=` 的 systemd。核对 `/var/lib/surreal-ck-delivery` 由 `surreal-ck-delivery` 持有并为 `0700`。备份由这个用户执行，以只读方式挂载交付状态目录。其独立 `0700` 工作目录在 `/run/surreal-ck-delivery-backup`。
2. 为 `delivery-state/` 添加单独的 R2 生命周期规则，默认保留 90 天。确认 SurrealDB 的 35 天规则匹配 `surrealdb/`。交付对象名为 `delivery-state-<UTC 时间戳>.cms`，可用 `delivery-state/production` 和 `delivery-state/sandbox` 区分环境。备份凭证仅需写入和回读交付对象，恢复使用独立只读凭证。若现有同桶通道无法提供受限前缀权限，沿用同一异地 R2 账户并为交付备份使用独立私有桶。 [R2 生命周期](https://developers.cloudflare.com/r2/buckets/object-lifecycles/) · [R2 前缀授权](https://developers.cloudflare.com/r2/api/s3/temporary-credentials/)
3. 创建配置目录。通过既有受控运维渠道在其中放置下面四个文件，属主 `root:root`，权限 `0600`。保留收件证书指纹和轮换记录，CMS 解密私钥存放在独立恢复环境的密码库，旧私钥至少保留到关联对象全部过期。 [systemd 凭据文件](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#LoadCredential=ID%5B:PATH%5D)

   ```sh
   install -d -o root -g root -m 0700 /etc/surreal-ck-delivery-backup
   ```

   | 文件 | 内容 |
   | --- | --- |
   | `backup.env` | `DELIVERY_BACKUP_REMOTE=offsite:example-bucket/delivery-state/production`，将示例 remote、桶和环境替换为本次配置 |
   | `recipient.pem` | 已核验指纹的备份收件公钥证书，X.509 PEM |
   | `rclone.conf` | 上述 `offsite` remote 对应的交付专用备份配置。S3 凭证无权检查或创建桶时设置 `no_check_bucket = true` |
   | `ops-alert.env` | `OPS_ALERT_COMPANY_URL` 和 `OPS_ALERT_COMPANY_KEY`，可选 `OPS_ALERT_COMPANY_NS`、`OPS_ALERT_COMPANY_DB`、`OPS_ALERT_COMPANY_ACCESS`，默认 `company`、`main`、`ops_alert_writer` |

4. 从通过 CI 的仓库顶层安装脚本和单元。运行首次备份，核对成功后启动定时器。定时器每天 `03:15 UTC` 运行，主机恢复开机后补跑错过的日程。

   ```sh
   install -o root -g root -m 0755 scripts/deploy/delivery-state-backup.py /usr/local/sbin/sck-delivery-state-backup
   install -o root -g root -m 0755 scripts/deploy/ops-alert/sck-ops-alert.py /usr/local/sbin/sck-ops-alert
   install -o root -g root -m 0644 scripts/deploy/delivery/surreal-ck-delivery-backup.service \
     scripts/deploy/delivery/surreal-ck-delivery-backup-alert.service \
     scripts/deploy/delivery/surreal-ck-delivery-backup.timer /etc/systemd/system/
   systemd-analyze verify /etc/systemd/system/surreal-ck-delivery-backup.service \
     /etc/systemd/system/surreal-ck-delivery-backup-alert.service \
     /etc/systemd/system/surreal-ck-delivery-backup.timer
   systemctl daemon-reload
   systemctl start surreal-ck-delivery-backup.service
   journalctl -u surreal-ck-delivery-backup.service -n 20 --no-pager
   systemctl enable --now surreal-ck-delivery-backup.timer
   systemctl list-timers surreal-ck-delivery-backup.timer
   ```

5. 将 `status: ok` 回执中的对象名、SHA-256 和时间写入独立受限回执存储，供恢复时核对。在隔离环境演练一次上传失败，确认 `OnFailure=` 启动独立通知单元，且公司系统 `ops_alert` 收到对应 `critical` 事件。通知单元只使用公司出口。告警配置缺失或写入失败时，该单元会失败，在 `journalctl -u surreal-ck-delivery-backup-alert.service` 查看脱敏结果。

## 隔离恢复和验签

1. 在隔离恢复主机准备经过校验的仓库版本及其依赖、同名 `surreal-ck-delivery` 用户和该用户独占的加密工作区。使用只有交付前缀读取权限的 rclone 配置。从受限回执存储取对象名和密文 SHA-256，从密码库按授权临时取出匹配证书的 CMS 解密私钥，确保文件归恢复执行用户所有且为 `0600`。恢复流程只操作下面新建的工作区。
2. 以隔离恢复主机上的交付用户从仓库顶层运行。环境变量 `RECOVERY_ROOT`、`RECIPIENT_CERT`、`RECIPIENT_KEY`、`RECOVERY_RCLONE_CONFIG`、`RECOVERY_REMOTE`、`BACKUP_OBJECT` 和 `BACKUP_SHA256` 分别指向上述路径或回执值。

   ```bash
   set -euo pipefail
   umask 077
   test "$(id -un)" = surreal-ck-delivery
   work=$(mktemp -d "$RECOVERY_ROOT/delivery-state.XXXXXX")
   python3 -B scripts/deploy/delivery-state-backup.py restore \
     --scratch "$work" --certificate "$RECIPIENT_CERT" --key "$RECIPIENT_KEY" \
     --rclone-config "$RECOVERY_RCLONE_CONFIG" --remote "$RECOVERY_REMOTE" \
     --object "$BACKUP_OBJECT" --sha256 "$BACKUP_SHA256"
   test -z "$(find "$work/restored" \
     \( ! -user surreal-ck-delivery -o ! -group surreal-ck-delivery \
       -o -type d ! -perm 0700 -o -type f ! -perm 0600 -o -type l \) -print -quit)"
   ```

   脚本依次校验密文 SHA-256、GCM 认证标签和归档白名单，再把结果放到新建的 `$work/restored`。任何步骤失败时使用新的临时目录重试。

3. 将 `TRUSTED_LICENSE_PUBLIC_KEYS` 指向已独立验证的发布清单中 `licensePublicKey` 字段保存的 PEM。对有轮换的环境，该文件须包含仍受信的历史公钥。沿用应用的验签函数逐个验证许可证，并核对归档路径上的 ID 和升级截止日。

   ```sh
   pnpm --filter deployer exec bun --no-env-file run - "$work/restored" "$TRUSTED_LICENSE_PUBLIC_KEYS" <<'TS'
   import { createPublicKey } from "node:crypto";
   import { readdir } from "node:fs/promises";
   import { join } from "node:path";
   import { verifySelfHostedLicense } from "@surreal-ck/shared/self-host-license";

   const [state, trusted] = Bun.argv.slice(2);
   try {
     if (!state || !trusted) throw new Error();
     const keys = await Bun.file(trusted).text();
     const derived = createPublicKey(await Bun.file(join(state, "license-signing-key.pem")).text());
     if (derived.asymmetricKeyType !== "ed25519"
       || !keys.trim().split(/(?=-----BEGIN PUBLIC KEY-----)/u).some(pem => derived.equals(createPublicKey(pem.trim())))) {
       throw new Error();
     }
     let verified = 0;
     for (const id of await readdir(join(state, "licenses"))) {
       for (const name of await readdir(join(state, "licenses", id))) {
         const envelope = await Bun.file(join(state, "licenses", id, name)).json();
         const license = verifySelfHostedLicense(envelope, keys, id);
         if (name !== license.updates_until + ".json") throw new Error();
         verified++;
       }
     }
     if (!verified) throw new Error();
     console.log("已验证许可证 " + verified + " 份");
   } catch {
     console.error("签发密钥、许可证签名或文件绑定校验失败");
     process.exitCode = 1;
   }
   TS
   ```

4. 记录归档时间、恢复耗时、验签数量和属主权限检查结果，每月重复演练。归还或销毁临时解密私钥副本并清理隔离工作区。正式恢复另走变更流程，先回查控制面租约和云侧订单标签，再恢复交付服务。跨重装仍在处理的订单应按授权流程重新取得所需输入和临时访问。
