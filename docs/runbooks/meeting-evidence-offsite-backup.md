# 会议存证文件异地备份与隔离恢复（D50）

**状态：交付工具，不代表主机已安装。** [D50 / #621](https://github.com/MainListActivity/surreal_ck/pull/621) 核实当时仅有数据库异地备份、交付备份两个定时器，存证卷没有离机副本。数据库备份中的会议元数据不能重建录制。由产品负责人（root）完成下文主机、R2 及公司运维登记；在首份实际 R2 回读、告警投递和独立恢复回执到齐前，不写「生产备份已验收」。

| 保护什么 | 不保护什么 |
| --- | --- |
| 已封存的 `MEETING_EVIDENCE_DIR` 合格密文对象，异地 R2、保留 35 天；与数据库/交付前缀分开。 | 未封存或活动中的录制、Egress 明文暂存、普通附件、数据库逻辑导出、环境文件及密钥，均不在这份归档中。 |
| 独立托管备份 SHA-256/回执，用它识别对象，异地下载后再验摘要。 | ZIP/tar 校验、桶内哈希、备份回执都不替代**独立来源的会议明文可信根**。解密主密钥及所需历史版本与可信根由独立保管人保管；备份机/桶不接收密钥。 |

D50 的删除承诺：“已删除内容不会从在线存储恢复；离线备份中的副本最长保留 35 天后自动失效，期间不会被重新上线。” 已作删除标记的会议即使备份未过期也不能恢复到运行服务。35 天是历史副本的轮转上限，不是在线存证自动删除策略、对外合同留存期限或运营人员可以延长的手工宽限。

## 1. Root 先准备 R2、密钥托管与运营出口

1. 在独立故障域使用现有 R2 账户，设**专用私有桶**，以下用 `<evidence-bucket>/meeting-evidence/`。无公开域名、r2.dev 或公开读策略。不要给数据库 `surrealdb/`、交付或其他租户的前缀加规则。在 R2 控制台单独新增该前缀的**创建后 35 天到期删除**规则；不要用覆盖整份桶配置的命令。核对已启用、前缀（含斜杠）、天数及锁/复制策略；若有版本、复制目标或未完成的分段上传，应单独核实没有残留超期副本。规则配置和轮转观察各保留一份去标识化回执。
2. 恢复时从独立可信时间/回执计算副本年龄，**满 35 天、来源/时间不明，一律不恢复**，即使对象仍能读出。[R2 生命周期说明](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)指出后台物理删除是异步的，不能以配置截图声称第 35 天立即擦除。用受控的轮转样本查到期时间和实际消失，超期留存由公司运维跟进，不用改写、复制或重新上传旧对象来刷新年龄。
3. 权限分别签发：备份端只能在本桶指定前缀创建本次新对象并回读校验；隔离恢复端使用**另一把**只读凭据。独立签发端依 [R2 临时凭据：Scope by action](https://developers.cloudflare.com/r2/api/s3/temporary-credentials/) 做本地签发，限定 bucket、prefix、TTL 和 `actions`；不要同时使用 `scope`。以 `PutObject / HeadObject / GetObject` 为写入+回读基线，只在 rclone 实际需要时加入受限的枚举或分段上传动作（例如 `ListObjectsV2 / CreateMultipartUpload / UploadPart / CompleteMultipartUpload`）；恢复端仅 `GetObject / HeadObject`，若必须列举才加同前缀枚举。不得授予对象删除、桶管理、规则更改或其他前缀权限。允许写入并不意味着服务端防覆盖：使用唯一对象名与独立回执识别任何替换，不把同一桶当作可信根。
4. [Temporary Credentials API](https://developers.cloudflare.com/api/resources/r2/subresources/temporary_credentials/methods/create/) 的宽泛 Object Read & Write 预设不能作为禁删证明。父级签发材料**不驻留备份单元**。由外部受控签发/轮换流程在每次定时任务前原子更新受限 rclone 配置，提供有效期长于单次传输的会话；失效须失败告警，不得退回长期账号。用独立测试桶和权限清单验证最小授权及跨前缀隔离，不拿生产对象做删除测试。
   rclone 的 S3 remote 配置使用 `provider = Cloudflare`、`env_auth = false`（不回退到宿主默认身份）、`no_check_bucket = true`（不尝试创建/探测桶）；短期签发方提供 `session_token` 及配套访问材料，不能只换 token 或省略它。默认 multipart cutoff 为 200 MiB；在隔离测试桶以超过实际 cutoff 的合成密文验证分段写与读回，不为图方便授予删除已完成对象的权限。
5. 为备份回执另挂独立持久介质，限制目录 0700、配置 0600。另由受控保管人保存**最新、完整的删除意图与完成记录**及其独立校验依据；不得依赖待恢复的历史快照自证某场会议「从未删除」。准备公司 `company/main` 运营告警路由，登记 unit、轮转和故障值班人。仅走公司运营，不把失败日志、录制、密钥或客户数据发送给用户。

## 2. 主机安装（仅 root 在已批准的维护窗口执行）

从已验签/已核准的发布提交安装，不从聊天复制可执行代码。先备好 Python 3.10+、rclone、systemd 和私有临时盘；核实现网 Bun 的存证目录与单元读取目录**相同**。以下命令不含任何凭据值；配置由保管人经密钥管理系统落地，禁止 `cat`、shell tracing 或从整份应用环境文件复制变量。

```sh
# 使用 Bash；以下操作在已核准发布源码树中，以 root 执行
umask 077
install -d -m 0700 /etc/surreal-ck-meeting-evidence-backup
# 将专用回执介质挂载于此；未挂载时停在此处，不在根盘临时凑一个同名目录。
mountpoint -q /var/lib/surreal-ck-meeting-evidence-custody || exit 1
# 仅调整这个新专用挂载的顶层目录，绝不递归修改线上存证卷
chown ubuntu:ubuntu /var/lib/surreal-ck-meeting-evidence-custody
chmod 0700 /var/lib/surreal-ck-meeting-evidence-custody
install -m 0755 scripts/deploy/meeting-evidence-backup.py /usr/local/sbin/sck-meeting-evidence-backup
install -m 0755 scripts/deploy/ops-alert/sck-ops-alert.py /usr/local/sbin/sck-ops-alert
install -m 0644 scripts/deploy/meeting-evidence/surreal-ck-meeting-evidence-backup{,-alert}.service /etc/systemd/system/
install -m 0644 scripts/deploy/meeting-evidence/surreal-ck-meeting-evidence-backup.timer /etc/systemd/system/
systemctl daemon-reload
systemctl show -p OnFailure surreal-ck-meeting-evidence-backup.service
```

在 `/etc/surreal-ck-meeting-evidence-backup/` 准备 `backup.env`（非密：`MEETING_BACKUP_REMOTE=offsite:<evidence-bucket>/meeting-evidence`），以及分别供 `LoadCredential` 读取的 `rclone.conf` 和仅含公司出口的 `ops-alert.env`；不要把凭据写进 `backup.env`、unit 或 CLI 参数。告警配置使用独立的公司 writer，目标 `company/main`，不要配置 webhook/个人目的地。检查文件属主/权限，只查元数据，不打印内容。默认备份进程以 `ubuntu:ubuntu` 读取 `/var/lib/surreal-ck/meeting-evidence`（系统级只读）；回执挂载及 `/var/cache/surreal-ck-meeting-evidence-backup` 分别存回执、临时归档。单元先执行 `ExecStartPre=/usr/bin/mountpoint -q /var/lib/surreal-ck-meeting-evidence-custody`；挂载消失应失败并触发公司告警，不写入根盘同名目录。三处目录必须互不嵌套、规范路径、0700 且归执行用户；密文文件为 0600。若实际服务用户或路径不同，先核对并调整单位配置，不改线上文件归属来迁就示例。临时盘按整份密文归档预留容量，不使用公共 /tmp 或明文暂存卷。定时器为每日 **04:15 UTC**、`Persistent=true`，包括停机后补跑也须能取得新凭据。

首次在隔离测试环境验证预期失败能进公司告警队列。生产上先跑一次，再启用计时器：

```sh
systemctl start surreal-ck-meeting-evidence-backup.service
systemctl show -p Result -p ExecMainStatus surreal-ck-meeting-evidence-backup.service
# 仅在确认「对象上传 + 从异地完整下载 + SHA-256 相符 + 独立介质有本次回执」后启用
systemctl enable --now surreal-ck-meeting-evidence-backup.timer
systemctl list-timers --all surreal-ck-meeting-evidence-backup.timer
```

`active`、计时器有下次执行时间、对象 HEAD 或 rclone 退出 0 都不能代替首份读回证据。不要把本机测试产生的对象记为 R2 成功。验收还需下一次**自动**执行的独立回执；由公司监控单独检查上次成功回执时间，定时器未运行/从未执行不会自动触发 OnFailure。托管回执与脱敏日志只在受限运维记录流转，不上传公开 CI。成功应有 `object/sha256/receipt`；`sealed` 是本次已封存数量，`unsealed_skipped` 不是已备份。独立介质上的 `*.tar.receipt.json` 保存 scope 的加密根，远端 tar 不含独立根文件；远端归档和回执仍可能含范围标识，均非可公开资料。独立 custody 的 `deletion-fences/` 保存**已观察到**的删除栅栏，`*.reserved` 永久保留以防复用对象名，两者都不能当临时文件回收。每日备份不是实时删除日志。失败或源卷变化时保留失败状态，不把没有有效回执的残留对象当成恢复点。

### 首次实际 R2 回执（root 填，仓库和替身测试不能代填）

在受控回执库记录：UTC、工具提交、备份对象别名、字节数、备份结果 SHA-256 **以及独立只读凭据下载所得 SHA-256**（两者相等）、匹配的独立 custody 回执索引、已封存/跳过数。对同一对象用专用只读身份做 S3 HeadObject，记录 `x-amz-expiration` 中的 UTC 到期日及 rule-id，核对匹配本前缀的 35 天规则；若工具隐藏该头或规则尚未生效，不将其记为已验证。另记首次自动运行、独立完整读回及 35 天到期后的物理清理观察；不在公共材料中输出响应正文、路径、访问标识、签名链接或配置。

## 3. 隔离恢复，不提供上线命令

1. 在没有生产 Bun/网关、不会被自动部署或索引的独立恢复环境，准备私有空目录、独立只读 rclone 配置和受控回执。禁止将生产路径作为 staging、解包目的地或临时目录。只读、固定且可信的删除权威视图须独立于待恢复快照，覆盖快照之后至当前的所有删除意图与完成记录；开始前确认检查点、连续性、完整性。灾损使最新删除记录不可知时标为**阻塞**，不能以新建空目录充当权威源。
2. 先核对回执真实、属于本桶/前缀、对象年龄未满 35 天；CLI 在下载前按回执对象名中的 UTC 拒绝未来时间和满 35 天的备份。隔离源视图、回执目录、scratch、staging 应互不重叠且由隔离执行用户持有，权限 0700，凭据配置置于这些目录以外。如下只在隔离主机运行，变量为已审批的本地路径，不是密钥内容：

```sh
umask 077
/usr/local/sbin/sck-meeting-evidence-backup restore \
  --remote "$MEETING_BACKUP_REMOTE" --rclone-config "$RESTORE_RCLONE_CONFIG" \
  --receipt "$TRUSTED_RECEIPT" --current-evidence-dir "$READONLY_CURRENT_EVIDENCE" \
  --staging-parent "$EMPTY_PRIVATE_STAGING_PARENT" --scratch "$PRIVATE_SCRATCH"
```

3. 成功 JSON 中 `stage` 指向本次新建目录，里面的 `quarantine/v1` 是**隔离暂存**，不是线上存证卷。核对异地下载 SHA-256、清单及保留/排除数量；与最新可信删除记录交叉核对，包括独立 custody 中晚于备份点的删除记录。在恢复前后重复核对，切勿仅以回执中的旧根或旧源卷证明未删除。待删除/已删除对象都不导出、不上线，也不能因这次恢复延长历史副本有效期。并发新删除、摘要错误、缺回执、缺可信根、解密失败或时间不可信时均停止；不自动重试恢复到业务目录。
4. 在隔离环境通过独立保管人提供的主密钥，使用匹配版本的存证读取/解密导出流程，仅对获准的、仍可保留的合成会议生成临时包。可信根取自独立存证域，绝不能从同一包的 manifest、R2 对象、下载参数或回执中的密文摘要推导。运行仓库的离线核验器：
   ```sh
   python3 scripts/verify-meeting-evidence.py "$UNPACKED_SYNTHETIC_BUNDLE" --trusted-root "$INDEPENDENT_ROOT"
   ```
   错根、篡改后的数据或缺失文件必须使核验失败；仅 SHA-256 或解包成功不叫可恢复。包含已删除项的旧快照应验证仍不能导出该项。只记录测试时间、代码版本、结果与受控回执索引，按隔离环境规程清理明文临时包和访问权限。**本流程止于演练，不发布任何恢复内容**；即使核验通过，也没有权限把删除过的数据重新上线。

### 原存证卷全损 / 删除权威不可证明：仅保留封锁密文

每天一次的媒体快照及独立介质已知栅栏都**不能证明上次快照之后没有发生新删除**。缺完整可信的当下存证卷与其后的独立删除记录时，不得把旧卷、旧票据或空目录当 `--current-evidence-dir`。此时禁止普通 restore 和任何下载/重新上线；为取证保留密文时只运行：

```sh
/usr/local/sbin/sck-meeting-evidence-backup stage-loss \
  --remote "$MEETING_BACKUP_REMOTE" --rclone-config "$RESTORE_RCLONE_CONFIG" \
  --receipt "$TRUSTED_RECEIPT" --staging-parent "$EMPTY_PRIVATE_STAGING_PARENT" --scratch "$PRIVATE_SCRATCH"
```

输出只在新隔离目录留下封锁标记和 `BLOCKED-ciphertext.tar`，应用已知的独立 `deletion-fences/`，不恢复独立根文件、不生成可挂载的 `v1`，不产生可下载包。不解除封锁、不手工拼接文件。如果最新删除权威永远无法独立恢复，这就是永久恢复阻塞，不因业务急需解除。在受控隔离环境记录演练后，按保管政策回收该次隔离目录、明文临时包及异常中断可能遗留的 scratch 密文碎片；先核对归属与标记，不泛删源卷/回执/栅栏/保留名。

## 4. 交付与仍待运维的回执

- **仓内能验**：合成密文、rclone 本地替身的上传/回读摘要、隔离恢复及拒绝路径。这不是主机安装、R2 生命周期、公司告警投递或真实灾备演练回执。
- **Root / 云管理员**：私有专桶及范围、无破坏权限与短期轮换、35 天生命周期及过期恢复拒绝、独立根/回执/最新删除权威、受控主机的首次和首个自动备份、公司告警实收、干净隔离环境恢复实证。任一未验不得作为已完成项。
- **失败处置**：记录上次成功读回、影响窗口及脱敏故障类型，通过 OnFailure 的 `surreal-ck-meeting-evidence-backup-alert.service`（`sck-ops-alert --company-only`）与公司值班处理权限、容量、密钥到期或数据变化；不强行放宽授权，不绕过回执或删除门禁，不执行 `rclone sync`、`rclone delete` 或反向覆盖存证卷。
