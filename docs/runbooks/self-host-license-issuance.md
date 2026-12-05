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

原交付订单的退款或拒付已入账时，交付服务拒绝新签发、读取签发结果用于安装及继续续费。已发出的许可证仍可离线校验，退款后的客户清理按自部署包 ADR 执行。升级截止日到期后，已安装版本可继续启动。 [自部署包 ADR §4](../adr/self-host-bundle.md#4-永久许可退款与升级)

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

## 续费收款与签发

1. 从原 `delivery_order` 核对 Paddle 环境、原购买交易 ID、`license_id`、客户和币种。在年度支持订阅上写入 `custom_data.delivery_order_id`（原购买 `txn_…`）或 `custom_data.license_id`（原 `lic_…`）。手工创建 CNY 年度一次性交易时在交易上写相同字段。可以同时提供两项，两项须指向同一订单。Paddle 会把订阅的自定义数据复制到其续费交易。 [Paddle 自定义数据](https://developer.paddle.com/build/transactions/custom-data/)
2. Webhook 以 `transaction.completed` 确认扣款，验证年度支持目录价格、数量、币种及原 Paddle 客户。USD/EUR 使用 `subscription_recurring` 交易，CNY 使用 `pc_support_cny_once` 的一次性交易。原始通知按 `event_id` 去重，每个环境下同一续费交易只处理一次。绑定缺失、不匹配或旧支付晚到造成顺序冲突时，查看 `_system.delivery_license_renewal` 中 `status = "review"` 的记录，按 `event_id` 回查 `billing_event` 和 Paddle 后台，再人工处理。
3. 用 Paddle 的实际扣款时间确定 UTC 付款日。通知没有扣款时间时使用事件发生时间。付款日不晚于原 `updates_until` 时从原截止日顺延一个公历年。中断后补缴从付款日顺延一个公历年，中断期不追溯补齐。闰日顺延至次年二月末。
4. 常驻交付服务领取已核验付款和预留的目标日期，以 `LicenseIssuer.renew(orderId, updatesUntil)` 对同一 ID 换签。签发结果仍在私有目录 `licenses/<license_id>/<updates_until>.json`，控制面收到回执后推进原订单的截止日。回执中断时，重试使用同一目标日期，若文件已发布则补回执。公司交付人员从私有目录取得新文件，按客户确认的维护流程交接。
5. 续费退款和拒付记入 `billing_event`，已有续费记录可用原续费交易 ID 关联；签发前已发现冲正的交易停止签发。签发后的冲正只登记，保留已签发文件和升级截止日。

迁移 061 为旧订单回填确定性的许可证 ID 和首年截止日。已经在交付目录手工换发的历史版本，需先对照实际签发文件核对控制面的截止日。客户可读组织名称的权威来源待确认，`licensee` 沿用原 Paddle 客户 ID。

## CNY 续费提醒

- 公司 Bun 后台启动后每小时扫描 CNY 许可，在进入到期前 30 天和 7 天的对应窗口时各登记一次。若停机跨过 30 天窗口，则发送当前窗口的提醒。已绑定且待签发的付款会暂停提醒。
- 同一订单和截止日复用同一笔 Paddle 付款链接。后台从目录获取 `pc_support_cny_once`，创建自动收款交易，链接存入 `_system.delivery_license_reminder.checkout_url`。交易携带原订单、许可证和链接所对应的截止日。若其中一个旧链接在订单已完成另一笔续费后才付款，交易进入人工复核。
- 公司系统 `ops_alert` 收到 `info` 事件，事件详情包含订单、许可证、截止日和付款链接。告警写入成功后记录对应提醒的送达时间。提醒由公司系统处理，无邮件发送。
- 使用既有 Paddle API 与公司告警配置。Paddle API key 须有 `price.read` 和 `transaction.write` 权限，且对应环境已设置支持 Paddle.js 的默认付款页面（本项目为营销站 `/pricing/`）。营销站使用同环境的客户端 token，客户确认条款后打开该笔交易。 [Paddle 付款链接](https://developer.paddle.com/build/transactions/default-payment-link/)
