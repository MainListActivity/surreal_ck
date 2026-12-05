# 私有云许可证签发

交付服务用独立系统用户读取签发私钥，通过 `/internal/delivery` 的 Bearer 凭证核验订单付款。测试与正式环境各用独立的控制面、签发密钥、状态目录和发布信任配置。

## 生成密钥与配置发布包

1. 在交付主机上准备由交付服务用户持有的 `0700` 状态目录，例如 `/var/lib/surreal-ck-deployer`。上级路径由系统管理员或交付服务用户控制。在交付主机的仓库中，以交付服务用户运行以下命令。

   ```sh
   license_state=/var/lib/surreal-ck-deployer
   pnpm --silent --filter deployer deliver --state-dir "$license_state" --generate-license-key
   ```

   CLI 把 PKCS#8 Ed25519 私钥写到状态目录的 `license-signing-key.pem`，权限为 `0600`，在标准输出打印 SPKI PEM 公钥。已有私钥时命令会拒绝覆盖。
2. 把公钥放进发布清单的 `licensePublicKey` 字段，保留 PEM 换行，使用发布清单自己的签名密钥签署清单。部署器核验清单后将该字段写入客户的 `config/license-key.pem`。公司签发私钥只保存在交付服务的私有目录和加密备份中。
3. 通过交付服务专用的受保护配置向进程注入 `DELIVERY_CONTROL_URL` 和 `DELIVERY_CONTROL_TOKEN`。前者为 Bun 控制面地址，支持 HTTPS 或本机回环。后者使用现有交付 Bearer 凭证，Bun 侧只配置对应的 `DELIVERY_CONTROL_TOKEN_SHA256`。

## 签发与装入

Paddle 订单的 SSH 安装会自动核验付款和取得许可证。部署计划提供 `orderId`、发布包和备份参数即可，签发文件路径和许可证 ID 由部署器填入。需要提前签发时，以交付服务用户执行以下命令，其中 `$order_id` 为本单 Paddle 交易 ID。

```sh
pnpm --silent --filter deployer deliver --state-dir "$license_state" --order "$order_id" --issue-license --format json
```

输出包含许可证 ID、升级截止日及文件路径。许可证保存在 `$license_state/licenses/<license_id>/<updates_until>.json`，各层权限为 `0700/0600`。许可证 ID 由 Paddle 环境和交易 ID 稳定派生。重试同一订单返回当前最新签发结果。首版 `licensee` 使用已核验付款的 Paddle 客户 ID，升级截止日按付款的 UTC 日期加一个公历年，闰日付款截止到下一年 2 月末。

退款或拒付已入账后，交付服务拒绝新签发、读取签发结果用于安装及续费。已经发出的许可证可以离线校验，退款后的客户清理按自部署包 ADR 执行。升级截止日到期后，已安装版本可继续启动。 [自部署包 ADR §4](../adr/self-host-bundle.md#4-永久许可退款与升级)

## 备份与轮换

1. 将 `license-signing-key.pem` 和 `licenses/` 纳入交付服务的加密备份，按签发密钥权限限制备份和恢复人员。恢复到对应环境的独立交付状态目录，核对服务用户所有权、目录 `0700`、文件 `0600`，再用对应可信公钥验证恢复后的许可证。对照隔离测试订单演练签发和恢复。
2. 以交付服务用户在同一文件系统生成新密钥。把命令输出的新公钥与仍在使用的历史公钥依次拼接进新清单的 `licensePublicKey`，重新签署发布清单并在隔离环境验证新旧许可证。

   ```sh
   rotation_dir=$(mktemp -d "$license_state/.rotation.XXXXXX")
   pnpm --silent --filter deployer deliver --state-dir "$rotation_dir" --generate-license-key
   ```

3. 在切换签发私钥前，准备好支持多把公钥的部署器和客户运行版本，并通过受控的维护流程把信任配置交付给将接收新签名的安装。仍使用旧版验证器的安装继续使用原许可证。核对旧私钥的加密备份后，在同一文件系统原子替换签发文件。确认后续签发使用新公钥验签，保留仍需验证的历史公钥。

   ```sh
   mv "$rotation_dir/license-signing-key.pem" "$license_state/license-signing-key.pem"
   rmdir "$rotation_dir"
   ```

4. 私钥泄露时启动签发密钥应急处置。删除可信公钥会使仅由该公钥签名的离线许可无法启动，须先安排受影响许可证换发及客户信任配置交接。

## 续费接口与待确认

`LicenseIssuer.renew(orderId, updatesUntil)` 供已核验续费收款的交付流程调用。它重新核验原订单的付款，沿用原 `license_id`，接受 `YYYY-MM-DD` 的新截止日，要求相对首签延长且不早于现行版本。当前续费版本可按相同截止日重试。签发后由交付服务取得最新文件。

续费付款事件到原订单的绑定、断续费补缴对应的截止日计算，以及客户可读组织名称的权威来源待确认。
