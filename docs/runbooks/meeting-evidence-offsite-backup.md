# 会议存证文件异地备份与隔离恢复（D50 / D51）

**当前安装口径：[D51 / #628](https://github.com/MainListActivity/surreal_ck/pull/628)。** 复用数据库备份的私有桶和凭据，首份离机副本不再以独立回执盘、专桶或短期签发系统为前置。D51 记录了主机配置和生命周期规则，不是首份生产上传成功证明。数据库备份不能重建录制；下述首份完整 R2 回读、定时轮次、公司告警与隔离恢复分别验收。

| 保护什么 | 不保护什么 |
| --- | --- |
| 已封存的 `MEETING_EVIDENCE_DIR` 合格密文对象，异地 R2、保留 35 天；与数据库/交付前缀分开。 | 未封存或活动中的录制、Egress 明文暂存、普通附件、数据库逻辑导出、环境文件及密钥，均不在这份归档中。 |
| 主机本地托管的备份 SHA-256/回执（与对象分开，但与源同盘），用它识别对象，异地下载后再验摘要。 | ZIP/tar 校验、桶内哈希、备份回执都不替代**独立来源的会议明文可信根**。解密主密钥及所需历史版本与可信根由独立保管人保管；备份机/桶不接收密钥。 |

D50 的删除承诺：“已删除内容不会从在线存储恢复；离线备份中的副本最长保留 35 天后自动失效，期间不会被重新上线。” 已作删除标记的会议即使备份未过期也不能恢复到运行服务。35 天是历史副本的轮转上限，不是在线存证自动删除策略、对外合同留存期限或运营人员可以延长的手工宽限。

## 1. Root 先准备 R2、密钥托管与运营出口

1. **不要创建新桶，不要替换整桶规则。** 当前目标是既有私有桶 `surreal-ck-offsite-backup` 的 `meeting-evidence/` 前缀。D51 记录 `meeting-evidence-expire-35d` 于 12 月 9 日生效，原 `surrealdb/` 规则未动。root 只读核对目标规则启用、前缀含斜杠、创建后 35 天删除，并确认原规则不变、桶无公开访问。到期后用受控样本观察实际消失；[R2 物理清理是异步的](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)。恢复操作满 35 天即拒绝，来源或时间不明同样拒绝，不复制旧对象刷新年龄。
2. **当前授权边界不是前缀级最小权限。** root 复用数据库备份现有的 rclone R2 读写配置，范围与原配置相同。新前缀用于隔离命名与生命周期，不会缩小共享凭证的能力；工具只操作会议备份对象，不因此允许操作者改写数据库副本或删除对象。不需要新建外部临时签发流程。后续可拆分前缀权限、短期签发、独立隔离恢复只读凭证及独立回执介质；这些不是首份备份的前置。
3. 回执和删除栅栏放单盘 VM 的受限目录；主机全损可能同时丢失回执及最新删除依据，R2 tar 本身不能证明未删除或取代独立明文可信根。保管人另行保管解密材料、独立可信根与最新删除权威，缺证据时按 §3 阻塞，不允许从历史快照自行补造。
4. 仅向公司 `company/main` 注册故障出口，登记 unit、值班人与轮转责任。首跑未成功不得把安装情况记作「生产备份已验收」。

## 2. 主机安装（仅 root 在已批准的维护窗口执行）

从已验签/已核准的发布提交安装，不从聊天复制可执行代码。先备好 Python 3.10+、rclone ≥ 1.53.3（接受 apt 版本后缀）及 systemd 和私有临时盘；核实现网 Bun 的存证目录与单元读取目录**相同**。以下命令不含任何凭据值；配置由保管人经密钥管理系统落地，禁止 `cat`、shell tracing 或从整份应用环境文件复制变量。

```sh
# 使用 Bash；以下操作在已核准发布源码树中，以 root 执行
umask 077
install -d -m 0700 /etc/surreal-ck-meeting-evidence-backup
# D51：回执在根盘，与线上存证目录分开；不递归更改线上数据所有权。
install -d -o ubuntu -g ubuntu -m 0700 /var/lib/surreal-ck-meeting-evidence-custody
# DB_BACKUP_RCLONE_CONFIG 由 root 指向数据库备份已在用的配置路径；不打印/粘贴内容。
install -o root -g root -m 0600 "${DB_BACKUP_RCLONE_CONFIG:?请先设置已有配置路径}" /etc/surreal-ck-meeting-evidence-backup/rclone.conf
install -m 0755 scripts/deploy/meeting-evidence-backup.py /usr/local/sbin/sck-meeting-evidence-backup
install -m 0755 scripts/deploy/ops-alert/sck-ops-alert.py /usr/local/sbin/sck-ops-alert
install -m 0644 scripts/deploy/meeting-evidence/surreal-ck-meeting-evidence-backup{,-alert}.service /etc/systemd/system/
install -m 0644 scripts/deploy/meeting-evidence/surreal-ck-meeting-evidence-backup.timer /etc/systemd/system/
# 保留仓内默认单元；只在批准采用 D51 的主机覆盖挂载检查。
install -d -m 0755 /etc/systemd/system/surreal-ck-meeting-evidence-backup.service.d
printf '%s\n' '[Service]' 'ExecStartPre=' 'ExecStartPre=/usr/bin/test -d /var/lib/surreal-ck-meeting-evidence-custody' > /etc/systemd/system/surreal-ck-meeting-evidence-backup.service.d/10-d51-no-custody-mount.conf
systemctl daemon-reload
systemctl show -p DropInPaths -p ExecStartPre surreal-ck-meeting-evidence-backup.service
systemctl show -p OnFailure surreal-ck-meeting-evidence-backup.service
```

在 `backup.env` 中设置非密目标 `MEETING_BACKUP_REMOTE=<现有 remote 别名>:surreal-ck-offsite-backup/meeting-evidence`（将占位符替换为已有别名，不新建桶）。单元通过 `LoadCredential=rclone.conf:/etc/surreal-ck-meeting-evidence-backup/rclone.conf` 读取配置，不把内容放进环境变量或命令行。源配置轮换时由 root 同步更新此副本；只用 stat 核对元数据。独立的 `ops-alert.env` 也通过 LoadCredential 注入，仅允许公司 writer。D51 记录主机告警程序已升级、原文件留存为 `.bak-20261209`；root 已核对本单元首次失败后 OnFailure 投递至 `company/main`，这是告警回执，不是备份回执。

确认单元用户 ubuntu 可只读访问真实存证目录；规范源、回执、scratch 路径互不嵌套，临时盘按完整密文归档预留容量。目录应为执行用户持有的 0700，密文为 0600。目录存在检查不验证独立磁盘，在 D51 主机上这是有意选择；有独立挂载的主机继续使用默认单元。每日 **04:15 UTC**，`Persistent=true`。工具先以 `rclone version` 核对版本，随后以不带 `--size` 的 `rclone rcat` 串流上传唯一对象；回读、restore 和 stage-loss 使用 `rclone cat`。未知长度的 S3 流默认 5 MiB 分片 × 10,000，单归档约 48.8 GiB 上限；接近上限前应在隔离环境以目标归档规模验证更大的分片配置和内存需求，再由 root 应用到本单元的配置副本。不要靠重传绕过限额。运维核对实际字节与摘要，不以列桶、对象存在或客户端成功退出代替。失败格式为 `R2 {upload|readback|restore download} failed: rclone exit=N category={unknown flag|auth|not found|network|s3 protocol|other}`；告警只发公司并指向该单元 journal，不包含原始诊断，勿转发原始 provider stderr 或启用请求调试。

[Cloudflare 官方 rclone 指南](https://developers.cloudflare.com/r2/examples/rclone/)指出 **低于 v1.59 的客户端可能在某些 R2 请求收到 401**。最低版本检查只保证脚本命令兼容，不替代真实 R2 首跑；若已知有效的配置仍在旧客户端报 auth/协议错，保留脱敏证据，先由 root 验证较新的受支持版本，只为本单元通过 PATH drop-in 使用独立、已校验的二进制；不要覆盖数据库备份使用的 rclone、扩大凭据范围或启用 timer。

首次在隔离测试环境验证预期失败能进公司告警队列。生产上先跑一次，再启用计时器：

```sh
systemctl start surreal-ck-meeting-evidence-backup.service
systemctl show -p Result -p ExecMainStatus surreal-ck-meeting-evidence-backup.service
# 仅在确认「对象上传 + 从异地完整下载 + SHA-256 相符 + 本地 custody 有本次回执」后启用
systemctl enable --now surreal-ck-meeting-evidence-backup.timer
systemctl list-timers --all surreal-ck-meeting-evidence-backup.timer
```

`active`、计时器有下次执行时间、对象 HEAD 或 rclone 退出 0 都不能代替首份读回证据。不要把本机测试产生的对象记为 R2 成功。验收还需下一次**自动**执行的另一份回执；由公司监控单独检查上次成功回执时间，定时器未运行/从未执行不会自动触发 OnFailure。托管回执与脱敏日志只在受限运维记录流转，不上传公开 CI。成功 journal JSON 应有 `object, sha256, bytes, readback_sha256, readback_bytes, receipt, sealed, unsealed_skipped`。核对 `sha256 == readback_sha256` 及 `bytes == readback_bytes > 0`；在主机上将返回的 receipt 路径对应到本次对象的回执，并从其中只提取对象名编码的 UTC、字节数及 SHA，不复制整份 JSON（含 remote、roots 等）。例如确认路径位于 custody 后运行：

```sh
python3 - "$RECEIPT" <<'PYTHON'
import json, re, sys
with open(sys.argv[1], encoding="utf-8") as f:
    receipt = json.load(f)
match = re.fullmatch(r"meeting-evidence-([0-9]{8}T[0-9]{6}Z)-[a-f0-9]{32}\.tar", receipt["object"])
if not match:
    raise SystemExit("invalid receipt object")
print(json.dumps({"utc": match[1], "bytes": receipt["bytes"], "sha256": receipt["sha256"]}))
PYTHON
```

`sealed` 是本次已封存数量，`unsealed_skipped` 不是已备份。本地受限目录中的 `*.tar.receipt.json` 保存 scope 的加密根，远端 tar 不含独立根文件；远端归档和回执仍可能含范围标识，均非可公开资料。本地 custody 的 `deletion-fences/` 保存**已观察到**的删除栅栏，`*.reserved` 永久保留以防复用对象名，两者都不能当临时文件回收。每日备份不是实时删除日志。失败或源卷变化时保留失败状态，不把没有有效回执的残留对象当成恢复点。

### 不认识的文件与「不完整」

- 归档后另存的更正记录随原包备份，删除后与原包内容一样不再恢复。
- 存证目录出现工具不认识的文件或目录时，已认识的内容照常备份、上传和回读。不认识的内容不复制，回执写 `complete: false`、`unrecognized`（数量）和最多 50 个 `unrecognized_objects`（路径，仅在受限回执中），进程以退出码 **3** 结束，由 OnFailure 告警。告警中 `ExecMainStatus=3` 表示「已有可恢复的归档，但不完整」，其他非零值表示本轮没有产生新回执。
- 巡检把 `complete: false` 的回执报为存证备份失败，直到下一份完整回执产生。没有该字段的旧回执按原规则判断。
- 处理：由 root 只读查看回执中的路径，确认来源后升级备份工具。不删除、改名或移动存证目录中的文件来消除告警。
- 已认识的文件权限不对、是链接或内容损坏时，整轮仍然中止。

### 首次实际 R2 回执（root 填，仓库和替身测试不能代填）

在受控回执库记录：UTC、工具提交、备份对象别名、字节数、备份结果 SHA-256 **以及从 R2 完整下载所得 SHA-256**（两者相等；注明本次是否仍使用共享凭据）、匹配的本地 custody 回执索引、已封存/跳过数。对同一对象使用获准身份只读查询 S3 HeadObject，记录 `x-amz-expiration` 中的 UTC 到期日及 rule-id，核对匹配本前缀的 35 天规则；若工具隐藏该头或规则尚未生效，不将其记为已验证。另记首次自动运行、完整读回及 35 天到期后的物理清理观察；不在公共材料中输出响应正文、路径、访问标识、签名链接或配置。

## 3. 隔离恢复，不提供上线命令

1. 在没有生产 Bun/网关、不会被自动部署或索引的独立恢复环境，准备私有空目录、独立只读 rclone 配置和受控回执（独立凭据尚未完成时，将独立恢复验收标为待加固，不向隔离机分发共享读写凭证）。禁止将生产路径作为 staging、解包目的地或临时目录。只读、固定且可信的删除权威视图须独立于待恢复快照，覆盖快照之后至当前的所有删除意图与完成记录；开始前确认检查点、连续性、完整性。灾损使最新删除记录不可知时标为**阻塞**，不能以新建空目录充当权威源。
2. 先核对回执真实、属于本桶/前缀、对象年龄未满 35 天；CLI 在下载前按回执对象名中的 UTC 拒绝未来时间和满 35 天的备份。隔离源视图、回执目录、scratch、staging 应互不重叠且由隔离执行用户持有，权限 0700，凭据配置置于这些目录以外。如下只在隔离主机运行，变量为已审批的本地路径，不是密钥内容：

```sh
umask 077
/usr/local/sbin/sck-meeting-evidence-backup restore \
  --remote "$MEETING_BACKUP_REMOTE" --rclone-config "$RESTORE_RCLONE_CONFIG" \
  --receipt "$TRUSTED_RECEIPT" --current-evidence-dir "$READONLY_CURRENT_EVIDENCE" \
  --staging-parent "$EMPTY_PRIVATE_STAGING_PARENT" --scratch "$PRIVATE_SCRATCH"
```

3. 成功 JSON 中 `stage` 指向本次新建目录，里面的 `quarantine/v1` 是**隔离暂存**，不是线上存证卷。核对异地下载 SHA-256、清单及保留/排除数量；与最新可信删除记录交叉核对，包括 custody 中晚于备份点的删除记录。在恢复前后重复核对，切勿仅以回执中的旧根或旧源卷证明未删除。待删除/已删除对象都不导出、不上线，也不能因这次恢复延长历史副本有效期。并发新删除、摘要错误、缺回执、缺可信根、解密失败或时间不可信时均停止；不自动重试恢复到业务目录。
4. 在隔离环境通过独立保管人提供的主密钥，使用匹配版本的存证读取/解密导出流程，仅对获准的、仍可保留的合成会议生成临时包。可信根取自独立存证域，绝不能从同一包的 manifest、R2 对象、下载参数或回执中的密文摘要推导。运行仓库的离线核验器：
   ```sh
   python3 scripts/verify-meeting-evidence.py "$UNPACKED_SYNTHETIC_BUNDLE" --trusted-root "$INDEPENDENT_ROOT"
   ```
   错根、篡改后的数据或缺失文件必须使核验失败；仅 SHA-256 或解包成功不叫可恢复。包含已删除项的旧快照应验证仍不能导出该项。只记录测试时间、代码版本、结果与受控回执索引，按隔离环境规程清理明文临时包和访问权限。**本流程止于演练，不发布任何恢复内容**；即使核验通过，也没有权限把删除过的数据重新上线。

### 原存证卷全损 / 删除权威不可证明：仅保留封锁密文

每天一次的媒体快照及本地 custody 已知栅栏都**不能证明上次快照之后没有发生新删除**。缺完整可信的当下存证卷与其后的独立删除记录时，不得把旧卷、旧票据或空目录当 `--current-evidence-dir`。此时禁止普通 restore 和任何下载/重新上线；为取证保留密文时只运行：

```sh
/usr/local/sbin/sck-meeting-evidence-backup stage-loss \
  --remote "$MEETING_BACKUP_REMOTE" --rclone-config "$RESTORE_RCLONE_CONFIG" \
  --receipt "$TRUSTED_RECEIPT" --staging-parent "$EMPTY_PRIVATE_STAGING_PARENT" --scratch "$PRIVATE_SCRATCH"
```

输出只在新隔离目录留下封锁标记和 `BLOCKED-ciphertext.tar`，应用已知的 custody `deletion-fences/`，不恢复独立根文件、不生成可挂载的 `v1`，不产生可下载包。不解除封锁、不手工拼接文件。如果最新删除权威永远无法独立恢复，这就是永久恢复阻塞，不因业务急需解除。在受控隔离环境记录演练后，按保管政策回收该次隔离目录、明文临时包及异常中断可能遗留的 scratch 密文碎片；先核对归属与标记，不泛删源卷/回执/栅栏/保留名。

## 4. 交付与仍待运维的回执

- **仓内能验**：合成密文、rclone 本地替身的上传/回读摘要、隔离恢复及拒绝路径。这不是主机安装、R2 生命周期、公司告警投递或真实灾备演练回执。
- **Root / 云管理员验收**：记录工具版本、单元及 drop-in 实际生效、私有桶/目标前缀及原有规则不变。取得首跑和首个自动备份两份去标识回执，分别记录完整回读、摘要/字节数、封存/跳过数、回执索引；记录到期元数据及后续实际轮转。公司告警实收和干净隔离环境恢复各自留证，未验项目明确标待验。独立只读恢复凭据、独立回执介质以及权限收窄属于后续加固；不阻塞首份备份，也不视为已实施。
- **失败处置**：记录上次成功读回、影响窗口及脱敏故障类型，通过 OnFailure 的 `surreal-ck-meeting-evidence-backup-alert.service`（`sck-ops-alert --company-only`）与公司值班处理权限、容量、密钥到期或数据变化；不强行放宽授权，不绕过回执或删除门禁，不执行 `rclone sync`、`rclone delete` 或反向覆盖存证卷。
