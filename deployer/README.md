# 自带服务器的 SSH 交付准备

本包提供自带服务器通道的订单密钥、主机预检和授权清理。SSH 只连接订单登记的地址和主机公钥，只使用订单对应的 Ed25519 身份。私钥由独立 OpenSSH agent 在内存中保管一小时，订单目录只保存 SSH 端点、主机公钥、公钥和吊销状态。[OpenSSH 客户端手册](https://man.openbsd.org/ssh_config) · [SSH Agent 协议](https://www.rfc-editor.org/rfc/rfc9987.html)

## 云交付

`pnpm --filter deployer cloud-worker` 启动独立交付进程。它在本机监听凭证上传，通过 `/internal/delivery` 领取和续领订单租约。浏览器从订单向导取得公开授权材料，向交付进程直传 age 密文。预检生成绑定规格、镜像、地域、入站规则和模块摘要的计划，控制面收到客户同意后才发放开通租约。`--once` 只处理一个租约，`--preflight-only` 只领取预检。主机安装见[交付服务手册](../docs/runbooks/self-host-delivery-service.md)。

服务使用独立操作系统用户、私有目录和专用 `ssh-agent`。运行服务需要 Bun、OpenSSH 和 OpenTofu。启用 AWS 需要 AWS CLI v2，启用 GCP 需要带公司 ADC 的 gcloud CLI，启用阿里云需要 ossutil v2。Azure 直接使用 Entra ID 和 ARM API。

| 配置 | 用途 |
| --- | --- |
| `DELIVERY_STATE_DIR` | 交付服务专用绝对路径，目录权限 0700。每单 OpenTofu state 和 plan 使用各自密钥加密，凭证和 SSH 数据密钥按单存放。许可证签发私钥亦保存在此服务目录。 |
| `DELIVERY_CONTROL_URL`、`DELIVERY_CONTROL_TOKEN` | 公司 Bun 控制面地址与服务令牌。Bun 配置令牌的 SHA-256 摘要。 |
| `DELIVERY_UPLOAD_PORT` | 本机凭证接收端口，默认 8788。通过 HTTPS 反代公开凭证接收路径，CORS 仅允许 `https://l.maplayer.top`。 |
| `DELIVERY_SSH_CIDR` | 生产固定出口 IPv4 的 `/32`。云模块生成一条临时 TCP 22 规则。 |
| `DELIVERY_CLOUD_AUTHORIZATION` | 与公司 Bun 相同的公开 JSON 配置，按云启用。AWS 的模板地址应指向本版本的 [CloudFormation 模板](authorization/aws-cloudformation.json)。 |
| 公司云身份 | AWS 使用配置对应的 IAM role 会话。GCP ADC 使用获准模拟客户服务账号的公司身份。Azure 的 `DELIVERY_AZURE_CLIENT_SECRET` 和阿里云的公司 RAM 访问材料由交付进程私下装配。 |

AWS 与阿里云使用按订单命名的角色和 External ID。GCP 使用本单专用且已启用结算的项目。Azure 由客户预先注册 `Microsoft.Compute`、`Microsoft.Network`、`Microsoft.Storage`，授权脚本创建本单专用资源组及作用域受限的两个自定义角色。预检分别使用 AWS IAM 模拟、GCP `testIamPermissions`、Azure 有效 RBAC 权限和阿里云 RAM 策略逐项核对。配额和可用区探测使用只读接口。运行时容量变化和组织策略由云平台在开通时校验。

开通输出包括固定 IP、SSH 用户、实例 ID、资源 ID 清单和备份桶的 endpoint、名称及访问方式。交付进程用云串口得到首次启动的主机公钥，再按 02 的发布包契约从 `inputs/<订单>/` 读取 `plan.json`、`release-key.pem`，并按 [IdP 开通手册](../docs/runbooks/self-host-idp-provisioning.md)从同目录读取 `administrator.json` 自动开通；没有配置管理凭据时仍读取预建 IdP 的 `identity.json`。该计划的备份目标需绑定本单桶，使用客户授权的独立备份身份。应用及信令 DNS 和签名发布包按 02 的流程准备。报价按 730 小时与 100 GiB 备份存储估算，云账单另计流量和税费。

交接先移除我方公钥并清除 agent 身份，再移除 TCP 22 临时规则，确认后擦除交付凭证。向导在完成或回滚后提供客户撤权命令。回滚只处理本单标签匹配资源，云平台缺少标签能力的子资源按等值描述或父资源归属核对。AWS 主路由表随 VPC 删除，Azure 授权阶段创建的资源组由客户保管。回滚至少两次读回空清单，依赖冲突可重试；存储保护、欠缺标签或云侧权限错误会保留在失败态。AWS、GCP 和阿里云的对象桶需要为空才能删除，Azure 本单存储容器的删除会清理其中的数据。

Paddle 私有云订单安装时通过交付控制面核验付款，并从交付服务的私有目录装入签发的许可证。密钥准备、单独签发和轮换见[私有云许可证签发手册](../docs/runbooks/self-host-license-issuance.md)。

不接入真实云账户也可以演练付款至交接与失败回滚，见[一键交付沙箱干跑](../docs/runbooks/delivery-dry-run.md)。

### 腾讯云与 Hetzner（即将推出）

两个模块沿用统一开通输出。当前验证覆盖假云接口、订单状态机、SSH 交接和 `tofu validate`。真实云账号验收完成后再开放。

- 腾讯云支持广州和香港，使用 S5 的 4/8、8/16、16/32 规格与 SSD 云硬盘。广州必须填写已备案的域名，或改选香港。预检核对 CAM 自定义策略、镜像和可用区、按量实例及 EIP 余量。角色按订单命名，使用 External ID 和 STS `AssumeRole`，会话最多一小时。公开配置 `tencent` 填写受信任 CAM 子用户的 ARN，交付进程从独立环境读取该身份的访问材料。客户需在目标地域启用云硬盘访问 KMS 的服务角色。 [腾讯云 CAM 角色](https://cloud.tencent.com/document/product/598/19381) · [云硬盘加密](https://cloud.tencent.com/document/product/362/38946)
- Hetzner 支持 Falkenstein 和 Nuremberg，采用 CPX32、CPX42、CPX62 随规格提供的 NVMe 根盘，至少满足对应档位的磁盘要求。客户为本单创建空项目，提交该项目的读写 API token 与单独的 Object Storage S3 凭证。预检通过 AWS CLI v2 读取项目桶，并核对常用云资源清单、规格和镜像。项目 token 无法按资源或操作收窄，客户需在控制台核对剩余配额和写权限。沙箱环境可以用公开配置 `"hetzner": true` 打开授权表单。 [Hetzner Cloud API](https://docs.hetzner.cloud/reference/cloud) · [Object Storage S3 凭证](https://docs.hetzner.com/storage/object-storage/faq/s3-credentials/)
- 两家均在加密的 OpenTofu 订单状态中生成主机 SSH 密钥，通过 cloud-init 安装，并固定主机公钥后才连接。交接移除本单登录公钥和 TCP 22 临时规则后擦除交付凭证。客户随后在各自的控制台撤销 CAM 角色，或删除项目 API token 与交付用 S3 凭证。
- 回滚保留非空备份桶，并在遇到缺失或变更的归属标记时保留失败状态。腾讯云以订单标签核对 COS 桶，系统盘随实例删除。Hetzner 的 S3 API 缺少桶标签，回滚仅处理本单专用项目中名称与订单标识完全匹配的桶。 [Hetzner S3 API 支持列表](https://docs.hetzner.com/storage/object-storage/supported-actions/)

### 华为云与 DigitalOcean（即将推出）

- 华为云支持北京四与香港，使用 C7 的 4/8、8/16、16/32 规格和 GPSSD 系统盘。北京四需填写客户已备案的域名，也可改选香港。客户提供 IAM 信任委托 URN 和目标地域的项目 ID。公开配置 `huawei` 指向获准代入委托的公司 IAM 子用户。交付器为每个阶段申请一小时的 STS 临时凭证，核对受托身份、项目、可用区、镜像及 ECS 和 EIP 剩余配额。 [华为云 IAM 信任委托](https://support.huaweicloud.com/intl/en-us/bestpractice-iam5/iam_01_1270.html) · [STS 临时凭证](https://support.huaweicloud.com/intl/en-us/api-iam5/AssumeAgency.html)
- DigitalOcean 支持纽约和法兰克福，采用 Basic S/M 和 CPU-Optimized L，单独挂载 100/200/500 GiB 块存储。交付进程使用 OpenTofu 1.11 或更新版本和 AWS CLI v2。客户在专用团队创建 Custom Scopes token 和独立的 Spaces Full Access 密钥，团队可沿用已有的地域默认 VPC。预检比对控制台清单、探测读取权限和常见的超范围访问，并核对默认 VPC、同团队的 Spaces 密钥及 Droplet 和 Reserved IP 余量。公开 API 无法枚举当前 PAT 的全部作用域，写入权限仍以客户控制台为准。 [DigitalOcean API 作用域](https://docs.digitalocean.com/reference/api/scopes/) · [VPC API](https://docs.digitalocean.com/products/networking/vpc/reference/api/vpcs/) · [Spaces 访问管理](https://docs.digitalocean.com/products/spaces/how-to/manage-access/)
- 两家共用订单输出和 SSH 交接流程。DigitalOcean 会等防火墙报告 TCP 22 规则已移除且没有待生效的变更。回滚时以订单标签或等值描述识别归属，DigitalOcean 的 Reserved IP 还需核对绑定的本单 Droplet，Spaces 桶需通过本单团队、地域和精确名称核验。归属不明的地址、非空备份桶或归属被更改的资源会使回滚保留失败状态。交接完成后在相应控制台撤销华为云信任委托，或撤销 DigitalOcean token 和 Spaces 密钥。 [DigitalOcean 防火墙 API](https://docs.digitalocean.com/reference/api/reference/firewalls/) · [Reserved IPs API](https://docs.digitalocean.com/reference/api/reference/reserved-ips/) · [Spaces 限制](https://docs.digitalocean.com/products/spaces/details/limits/)

### Oracle Cloud 与火山引擎（即将推出）

- Oracle Cloud 支持阿什本、法兰克福和新加坡。S/M/L 分别为 4/8/16 vCPU 和 8/16/32 GiB 内存。AMD E4 Flex 对应 2/4/8 OCPU，Ampere A1 Flex 对应 4/8/16 OCPU 并绑定 arm64 发布包。客户在租户根目录下为本单创建带订单标签的专用 compartment，在默认身份域创建专用 IAM 用户、组与受限策略。向导用加密表单接收该用户的 RSA API 签名密钥。预检核对组成员与策略、compartment、可用域、Ubuntu 24.04 镜像、shape 库存及 OCPU、内存和固定公网 IPv4 余量。开放沙箱表单可使用公开配置 `"oci": true`。 [OCI 密钥签名](https://docs.oracle.com/en-us/iaas/Content/API/Concepts/signingrequests.htm) · [容量报告](https://docs.oracle.com/en-us/iaas/Content/Compute/Tasks/launchinginstance.htm) · [服务配额](https://docs.oracle.com/en-us/iaas/Content/General/service-limits/overview.htm)
- 火山引擎支持北京和香港，使用 C3i 和 ESSD PL0。北京需填写客户已备案的域名，也可改选香港。公开配置 `volcengine` 指向公司 IAM 子用户的 TRN。客户仅提交订单角色 TRN，交付器用地域和操作白名单申请一小时的 STS 会话。预检核对会话身份、可用区库存、公共 Ubuntu 镜像、ECS 与 EIP 配额。对象存储使用目标地域的专用私有 TOS 桶。 [角色扮演](https://docs.volcengine.com/docs/iam/assume-role?lang=zh) · [配额](https://docs.volcengine.com/docs/ecs/ecs-resource-quota-management?lang=zh) · [TOS 接入地址](https://docs.volcengine.com/docs/torch-object-storage/regions-and-endpoints?lang=en)
- 两家交接先从主机移除本单公钥，再关闭交付出口的 TCP 22 并读回防火墙配置。回滚按订单标签定位并逐个读回资源，完成前连续两次确认清单为空。回滚会保留归属已改变的资源和非空备份桶。客户按交接提示撤销 OCI API 签名密钥或火山引擎 IAM 角色。现阶段验证覆盖假云 API、假 SSH 和十家模块的 OpenTofu 格式及静态检查。
- 报价采用内置价目，**以云账单为准**。当前验证覆盖假云接口、订单状态机、SSH 交接和 OpenTofu 格式及配置校验。真实账号的授权行为、开通和回滚需另行验收。

## 运营操作

1. 从客户取得主机地址、SSH 用户、端口和经独立渠道核验的主机公钥，写入 `known_hosts`。非 22 端口用 `[主机]:端口` 格式。
2. 启动订单专用的 agent shell，然后准备本单公钥。

   ```sh
   ssh-agent bash
   pnpm --filter deployer deliver --order ORD-001 --host app.example.com --user ubuntu --known-hosts ./verified-known-hosts --prepare-key
   ```

   将示例的订单号、主机、用户名和文件路径替换为本单的实际值。SSH 使用非默认端口时，在准备密钥的命令中加 `--port`。

3. 请客户把公钥加入该用户的 `~/.ssh/authorized_keys`，并用防火墙将 SSH 来源限制到交付出口。客户自有运维公钥继续使用。执行预检。

   ```sh
   pnpm --silent --filter deployer deliver --order ORD-001 --host app.example.com --preflight --format json
   ```

   预检支持 Ubuntu 22.04 / 24.04、Debian 12、RHEL 9、Rocky Linux 9 和 AlmaLinux 9，架构为 x86_64 或 aarch64。Ubuntu / Debian 须使用 Linux 5.15 或更新内核，EL9 支持发行版 5.14 内核。至少须有 4 vCPU、7 GiB 可见内存、根分区 80 GiB 可用空间、时间同步及非交互 sudo。SSH 预检超时或断开可自动重连。命令审计记录步骤、尝试次数、结果和耗时。默认输出中文，`--format json` 提供机器可读报告和审计。

4. 交接结束后吊销本单授权，再退出 agent shell。此操作只从目标用户的默认 `authorized_keys` 删除本单公钥，随后移除本地 agent 身份。客户侧仍需删除交付出口的 22 端口白名单。吊销时如果 SSH 断开且未收到确认，由客户用自己的通道核对该公钥状态。一小时内重跑可沿用同一订单身份，agent 退出或超时后由客户移除旧公钥，再建立新的交付会话。

   ```sh
   pnpm --filter deployer deliver --order ORD-001 --host app.example.com --revoke-key
   ```

`--state-dir` 可覆盖默认的 `~/.local/state/surreal-ck/deployer`，同一单使用同一个目录。订单 ID 使用字母、数字、下划线或连字符，从字母或数字开头，最多 64 字符。

## 自部署安装与身份交付

订单已付款并确认计划后，`--install --administrator-file` 自动开通该订单在 ma_hono 的租户、客户端和首个管理员。公开 OIDC 配置可在签名发布清单之前用 `--identity-metadata` 生成。已预建的订单用 `--identity` 读取原交接文件。安装成功后通过报告中的私有文件引用交接管理员激活链接。[自部署客户 IdP 开通与交付](../docs/runbooks/self-host-idp-provisioning.md)

### RHEL 9、Rocky Linux 9 与 AlmaLinux 9

自带服务器使用同一份按架构签名的发布包、安装阶段和回执。EL9 安装通过 `dnf` 准备 Podman、firewalld、age 和备份工具，Compose 通过本机 rootful Podman Unix socket 工作。Rocky 和 Alma 可从发行版软件源安装 `epel-release`。RHEL 主机须先由客户启用有效的系统软件源、CodeReady Builder 和 EPEL 9。Compose 提供程序使用经指纹和 RPM 签名验证的 Docker Compose 2.40.3，Podman 负责运行容器。 [Fedora EPEL 启用说明](https://docs.fedoraproject.org/en-US/epel/getting-started/) [Docker RPM 签名说明](https://docs.docker.com/engine/install/rhel/) [Podman systemd 服务](https://docs.podman.io/en/latest/markdown/podman-system-service.1.html)

保留 SELinux enforcing。Compose 为各客户数据和配置目录使用私有 `:Z` 绑定标签。Podman socket 仅在本机供特权执行器使用。EL9 的公开应用端口登记在 firewalld 默认 zone，客户仍须核对管理网卡、云防火墙和实际服务连通性。真实主机上的 SELinux 策略、firewalld 流量、systemd 开机恢复及管理员登录须在交付时验收。 [Podman 卷标签](https://docs.podman.io/en/latest/markdown/podman-run.1.html) [离线验证范围](../docs/runbooks/delivery-dry-run.md)

## 客户维护窗口升级

交付服务给已完成的付费订单提供一份签名目标版本。客户在原交付向导点「预约升级」，确认维护窗口，安装本次专用的 SSH 公钥和 TCP 22 临时入站规则，再确认授予访问。旧交付密钥不可复用。

```sh
pnpm --filter deployer upgrade --order "$order_id" --prepare --plan "$upgrade_plan" \
  --release-key "$release_public_key" --host "$customer_host" --user "$ssh_user" --known-hosts "$verified_hosts"
pnpm --filter deployer upgrade --order "$order_id"
```

第一条命令在交付服务状态目录登记版本与 SSH 主机公钥。第二条只领取指定订单的一次升级租约，供人工执行。常驻交付服务会自动领取，两个入口共享订单状态和同一窗口门禁。两者均使用现有 `DELIVERY_STATE_DIR`、`DELIVERY_CONTROL_URL`、`DELIVERY_CONTROL_TOKEN` 和 `DELIVERY_SSH_CIDR`。

升级前核验付款、Ed25519 许可证和目标发布日期，按原有镜像装载流程核验发布清单、镜像及静态包，生成停写快照并从客户桶回读验证。升级结果以实际容器镜像、应用健康和客户管理员重新登录为准。无迁移版本支持镜像回滚。迁移版本进入人工恢复，按签名发布清单指定的手册处理。结果和撤权回执可在原交付向导查看。 [维护窗口升级与恢复手册](../docs/runbooks/self-host-maintenance-upgrade.md)

## 拉取式升级代理

客户可在已接管的 Linux 主机上启用代理。代理仅主动发起 HTTPS 连接，按订单拉取已签名的目标版本。选择拉取通道的维护窗口沿用上面的备份、验收和恢复流程。原交付向导显示代理心跳、最近拉取结果和升级回执，并提供「停用代理」按钮。

```sh
pnpm --filter deployer upgrade --order "$order_id" --prepare --pull \
  --plan "$upgrade_plan" --release-key "$release_public_key"
```

交付端用该命令发布拉取式预约。主机安装、发布清单和停用命令见手册。 [拉取式升级代理手册](../docs/runbooks/self-host-pull-upgrade-agent.md)
