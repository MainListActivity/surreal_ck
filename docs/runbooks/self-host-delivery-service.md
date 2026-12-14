# 自部署交付服务安装

手册仅供运维在批准后执行。交付服务不连接公司数据库，不复用主应用用户、发布目录或 secret。沙箱付款验收与正式收款应使用各自的控制面、状态、签发密钥与发布信任配置，不要用正式订单演练退款。

## 主机用户、程序和密钥

1. 使用与发版一致的 Bun、OpenSSH 客户端和 OpenTofu；按启用的厂商安装 AWS CLI v2、gcloud 或 ossutil v2。将通过 CI 的仓库版本与已安装的 workspace 生产依赖放入 `/opt/surreal-ck-delivery/releases/<短 SHA>-ci<运行号>`，由 root 拥有并去掉组和其他用户的写权限。让 `/opt/surreal-ck-delivery/current` 指向该目录，Bun 放在 `/usr/local/bin/bun`。交付进程从自己的 `current` 启动。

2. 首次安装创建独立无登录用户。以下用 root shell 执行，关闭 shell tracing，不要重复覆盖已有 secret 文件。

   ```sh
   set +x
   umask 077
   useradd --system --user-group --no-create-home \
     --home-dir /var/lib/surreal-ck-delivery --shell /usr/sbin/nologin surreal-ck-delivery
   install -d -o surreal-ck-delivery -g surreal-ck-delivery -m 0700 /var/lib/surreal-ck-delivery
   install -d -o root -g root -m 0700 /etc/surreal-ck-delivery
   install -o root -g root -m 0600 scripts/deploy/delivery/service.env.example /etc/surreal-ck-delivery/service.env
   printf 'DELIVERY_CONTROL_TOKEN=%s\n' "$(openssl rand -hex 32)" >> /etc/surreal-ck-delivery/service.env
   install -o root -g root -m 0644 scripts/deploy/delivery/surreal-ck-delivery.service /etc/systemd/system/
   ```

   在 `service.env` 填写实际固定出口 IPv4 的 `/32`、启用厂商的公开授权 JSON 及必要的公司侧凭证；公司 Hono 使用相同公开授权 JSON（`ORIGIN_ENV_DELIVERY_CLOUD_AUTHORIZATION`）。命令行工具所需的可写文件放在私有状态目录；不要把云输出重定向到日志。systemd 以 root 读取 `0600` 文件，主应用只能拿到 token 摘要。内置 SSH agent 随服务启动，每单 SSH 私钥由云 worker 加载，支持在重启后从每单加密状态恢复。

3. 服务会在首次收到每张有效上传票据的 `POST /credentials/<order>/<credential>/recipient` 时**自动生成该票据独有的 age X25519 身份**，把私钥写入 `credentials/<credential>/identity.age-key`（`0600`），仅返回对应的 `age1…` 公钥。无需预置或导入长期 age 私钥；不要用同一身份加密多个订单。验证时检查文件权限或使用 `age-keygen -y <身份文件>` 仅导出公钥，不读取、复制、备份或打印私钥。控制面判定无需保留时擦除对应私钥和密文；未确认订单最多保留 72 小时，后台每 15 分钟检查一次。应保持凭证目录不进入系统快照或备份；文件覆盖不能保证在快照、复制或写时复制文件系统上抹除已有副本。

4. 按[私有云许可证签发手册](self-host-license-issuance.md)生成 Ed25519 签发密钥（与 age 身份不同），以服务用户运行密钥生成命令，使用 `/var/lib/surreal-ck-delivery` 为 `--state-dir`。客户签名发布清单须包含对应签发公钥。如果订单要进入实际开通和安装，运营需提前在 `inputs/<订单号>/` 准备已核验的 02 发布包、`plan.json`、`release-key.pem` 和绑定本单桶的备份输入；状态目录及各授权文件由服务用户独占。Paddle 订单的部署计划不要预填许可证引用，安装器通过受 Bearer 保护的付款接口签发，并核对签名及订单绑定。

   如需在部署阶段自动开通 IdP，按 [IdP 开通手册](self-host-idp-provisioning.md)设置 `DEPLOYER_MA_HONO_ORIGIN` 和 `DEPLOYER_MA_HONO_TOKEN_FILE`，并在本单输入目录准备 `administrator.json`。服务复用当前部署租约，无需另配 CLI 的订单控制面凭据。未设置管理凭据文件时，仍在本单输入目录提供预建 IdP 的 `identity.json`；已配置管理凭据但开通失败时不回退。

## 代理和配置发布

1. 为 `delivery-upload.maplayer.top` 配置指向同机 Caddy 的 DNS-only 记录，将[站点片段](../../scripts/deploy/delivery/Caddyfile)导入主机 Caddy 配置，按既有流程校验并重载 Caddy。选独立子域而不是 `l.maplayer.top/delivery-upload/*`：`l.maplayer.top` 在 Cloudflare Pages/Worker，独立 TLS 虚拟主机不需要更改边缘路由、CSP 或浏览器加密调用，且密文直达交付进程，不经过 Hono。Caddy 只公开 `/credentials/*`，不公开健康或控制面端点；保持该虚拟主机的访问日志禁用。Caddy 覆盖客户端地址头，服务按每 IP 60 次/分及全局 600 次/分限速。不要改为接受客户端提供的 IP 头；如改用 CDN，应另行设计可信代理边界。上传上限 16 KiB，CORS 只允许 `https://l.maplayer.top`。

2. 配置 GitHub `production` Environment 的两个 secret（从有权限的运维终端执行，明文 token 不离开交付主机）：

   ```sh
   printf '%s' 'https://delivery-upload.maplayer.top' |
     gh secret set ORIGIN_ENV_DELIVERY_UPLOAD_URL --repo MainListActivity/surreal_ck --env production
   # 以下管道的左侧在主机 root shell 中执行；只把摘要（64 位小写十六进制）送入右侧命令。
   sed -n 's/^DELIVERY_CONTROL_TOKEN=//p' /etc/surreal-ck-delivery/service.env |
     tr -d '\n' | sha256sum | cut -d' ' -f1 |
     gh secret set ORIGIN_ENV_DELIVERY_CONTROL_TOKEN_SHA256 --repo MainListActivity/surreal_ck --env production
   ```

   同一次 origin 发布会将两项写成 `DELIVERY_UPLOAD_URL` 和 `DELIVERY_CONTROL_TOKEN_SHA256`。不要配置 `ORIGIN_ENV_DELIVERY_CONTROL_TOKEN`，也不要把 hash 当 Bearer 使用。发布预检拒绝只配置其中一项；Paddle 沙箱私有云结账已启用时，必须配置两项方可发布。此门禁不检查 ma_hono 管理凭据，凭据仅在交付主机上按需配置。轮换时先暂停领取、排空当前工作，在主机更新 token、在 GitHub 更新摘要，再发布 origin 并恢复服务。

3. 运行 `systemctl daemon-reload`、`systemctl enable --now surreal-ck-delivery`。用 `curl -fsS http://127.0.0.1:8788/health` 检查进程监听（应返回 `ok`，不代表订单控制面或云可用）；公网 `/health` 和 `/internal/delivery/claim` 均应返回 404。查看 `journalctl -u surreal-ck-delivery` 是否反复报控制面失败。订单验收用批准的沙箱流程，交付完成及云侧撤权前不要退款。

## 停止、更新和异常恢复

按[交付状态备份手册](self-host-delivery-backup.md)安装独立定时器并验收首份可回读密文。该备份包含许可证签发状态与订单检查点，按文件白名单排除客户云凭证。

服务收到 SIGTERM 后拒绝新上传、不再发起新领取；当前阶段最多再运行 20 秒，其间继续续约并尝试提交检查点，然后取消工作，systemd 在 40 秒时强制结束残留进程。监听/连接和每单回执不依赖进程内存。骤停后保留状态目录并正常重启；控制面在旧租约过期后从上次检查点领取，用持久化开通回执跳过已完成的操作。若云资源已创建、但供应商工具还未持久化状态，部署器按现有云模块策略停止而不创建重复资源；运维应核对订单标签和私有审计，按向导执行受限回滚，不能手工删状态后重开。

### 首次启用随 origin 更新

1. 确认交付 unit 使用本机 `127.0.0.1:8788` 和上述目录结构，`current` 指向有效回退版本。第一次启用需要 origin 和正在运行的交付服务都包含维护探针。已安装的旧版由运维在获批窗口内按原人工流程切换一次，先暂停新交付和升级预约，等当前订单和凭证处理完毕，再复制经过验证的 release、切换链接、重启并检查 `/health`。自动助手遇到尚未支持握手的进程会推迟。
2. 在主机的 root shell 中，用 `sudo --version` 核对版本。规则以 Ubuntu 22.04 自带的 sudo 1.9.9 为兼容基线，使用 glob 匹配 origin 发布用户 `ubuntu` 的命令参数。glob 中的 `*` 也能匹配空格和额外参数。助手在访问任何目录或服务前，严格校验只传入一个 `<7 位小写十六进制 SHA>-ci<纯数字运行号>` 参数。从已审阅的仓库副本安装下列文件。[sudo 1.9.9 手册](https://github.com/sudo-project/sudo/blob/SUDO_1_9_9/docs/sudoers.mdoc.in)

   ```sh
   install -d -o root -g root -m 0755 /opt/surreal-ck-delivery /opt/surreal-ck-delivery/releases
   install -o root -g root -m 0755 scripts/deploy/delivery/sck-delivery-update /usr/local/sbin/sck-delivery-update
   visudo -cf scripts/deploy/delivery/sck-delivery-update.sudoers
   install -o root -g root -m 0440 scripts/deploy/delivery/sck-delivery-update.sudoers /etc/sudoers.d/sck-delivery-update
   visudo -c
   ```

   用 `sudo -l -U ubuntu` 核对有效授权，确认助手条目显示 `(root)`、`NOPASSWD`、`NOSETENV` 和上述 glob，且没有覆盖该助手的更宽规则。用 `sudo -l -U ubuntu -- /usr/local/sbin/sck-delivery-update a1b2c3d-ci123456789` 验证合法示例的授权匹配。列表查询只检查规则和参数，无需实际运行更新。

3. 下一次批准的 origin 发布验证成功后，检查 CI 日志中的 `delivery update <release> <结果>`。更新助手从 origin 的 `current` 所指 release 复制到交付目录，用临时目录落盘、原子切换符号链接，再重启 unit 并核对 `/health`。配置继续由 systemd 从原 `/etc/surreal-ck-delivery/service.env` 读取。

凭证目录非空时等待重试。目录为空后，助手短时暂停交付进程接收新工作，并通过本机 `/maintenance-ready` 确认在途操作已排空、控制面没有未过期的交付或升级租约。三次尝试仍不满足条件时，CI 报 `deferred`，origin 发布照常成功。控制面不可用时同样推迟。等订单结束后，在获批条件下由发布用户重试当前 origin release，参数传该次日志中的完整 release 名。

```sh
release_id='a1b2c3d-ci123456789'  # 替换为已验证且仍为 current 的 origin release 名
sudo -n -- /usr/local/sbin/sck-delivery-update "$release_id"
```

更新成功后保留 `current` 和 `previous` 所指的两个 release，清理更旧的同格式 release。新版本重启或探活失败时恢复此前的 `current` 并再次重启。遇到 `rollback-unhealthy` 应人工核对交付服务状态。若在切换期间主机断电或助手被强制终止，先核对两个链接和本机健康状态，再决定是否手动切回。助手和 unit 由运维单独安装更新。

## 客户维护升级

常驻服务独立领取已确认且在窗口内的升级预约。安装订单与升级预约使用各自租约，升级等待客户登录验收期间仍可处理首次交付。准备发布包、客户授权和故障恢复见[客户维护窗口升级手册](self-host-maintenance-upgrade.md)。
