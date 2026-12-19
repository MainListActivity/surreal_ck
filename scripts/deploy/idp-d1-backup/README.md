# IdP D1 只读异地备份与恢复演练


主机安装、05:15 UTC 定时和验收清单见 [INSTALL.md](INSTALL.md)，KV 与 R2 恢复见 [identity-material-recovery.md](identity-material-recovery.md)。
## 恢复目标与边界

- **站内急救**：新存储子系统（`version: production`）的 D1 Time Travel 默认开启，Workers Free 保留 7 天，可按 UTC 分钟或书签整库原地恢复，不能克隆到新库。恢复会取消正在执行的查询/事务，登录、授权码兑换、注册等依赖 D1 的流程可能出错；官方未承诺停机时长。恢复点之后的更新会丢失，需留存恢复前书签、检查凭据与撤销是否被回退，并演练重新登录。不把原地恢复纳入定时任务或生产演练。
- **站外副本**：D1 原生 `export`（包括 Wrangler 的远端导出）需要 D1 Write，并在导出期间阻塞查询，不符合本任务。每日任务只用 D1 Read 生成有界逻辑快照。在同一条读取语句里取得 DDL、行数和数据，不分页拼接多个时间点。超限、schema 漂移、读回不完整都不生成可发布密文；保持上一份成功备份并告警，不升级凭据。
- [Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) · [原生导出 API](https://developers.cloudflare.com/api/d1/methods/export/) · [只读查询 API](https://developers.cloudflare.com/api/d1/methods/query/) · [D1 限制](https://developers.cloudflare.com/d1/platform/limits/) · [D1 免费额度](https://developers.cloudflare.com/d1/platform/pricing/)

## 权限与密文交接

1. 创建专用的账户 API token：**Account → D1 Read**，只包含生产所在的那个账户；能限制固定出口时加 IP 限制，设轮换和过期时间。D1 权限组是账户级，不把脚本校验的 DB UUID 误报成 Cloudflare 侧的单库授权。无 D1 Edit/Write、Workers Scripts、KV、R2 或 DNS 权限。token 放主机受限凭据文件（400/600），不要放 argv、Shell 历史、日志或 Git。脚本的账户与 D1 UUID 来自运营配置，核对当前活动 Worker 的 DB 绑定再首次启用。
2. 定时任务运行主机只能获得 age 公钥；私钥留在独立受控恢复位置并验证可打开密文，不能与上传凭据同放。只交付唯一命名的加密文件给现有异地备份框架；框架按批准的命名空间、保留规则上传，读回或重新下载核 SHA-256 和字节数后才记成功。密文 SHA-256 不泄露明文；逐表清单、用户名、租户及任何原始响应只在加密包内。生产每日任务用现有专用对象上传身份，不借用 D1 token，不自动删除现存对象，也不新设告警路由。首期目标 RPO ≤24h（以最新验证成功的密文为准），恢复时间在演练中实测。
3. 如果当前异地桶也在同一 Cloudflare 账户，它能防 D1 误操作，但不能防整账户锁定；独立账户或主机框架已有的第二供应商目标才算账户级隔离。接入路径、保留期、运行用户与计时器以主机框架读回为准。初次只在低峰做一次有界只读导出，记录 D1 rows_read、耗时、大小和正常登录指标；需要运行方明确允许后才接每日 timer。Free 当前 5M 行读/日，是共享额度，不能把 SELECT 当作零成本。

## 先验数据恢复，再验登录

- **实物校验**：下载并验证密文 SHA/字节数；受控离线机器上使用私钥，恢复到一个全新 SQLite 或本地 D1，禁止监听外网、不绑定生产域名、Worker、KV/R2。先读回逐表行数（含零行表）、DDL 与关键索引/FK，再检查完整性。原始数据包括密码哈希、客户端凭据/授权状态，是敏感生产数据，不能进公共仓库、CI、普通工单或浏览器调试附件。
- **Cloudflare 兼容性与登录**：在单独测试账户建立全新的 D1，使用**同一导出脚本出的合成源密文**演练真实 D1 的文件导入。新库验明账户/UUID、空库、与生产绑定不同，无 Worker/域名接入；校验同一清单、`PRAGMA quick_check` 唯一返回 `ok`、`PRAGMA foreign_key_check` 零行。合成源携带至少一个测试租户、OIDC 公共客户端、启用用户和密码凭据。隔离 Worker 使用新建的空会话/注册 KV 与全新签名材料 R2；禁邮件、公司告警、Cron、生产路由，关闭默认公开预览。通过仅本机 Workerd 或经授权的私有测试入口，跑一次授权码+PKCE S256、真实密码登录和 token 兑换，再用隔离 JWKS 验签，核对 issuer/audience/subject/exp/nonce；同码重放拒绝，错误密码无可用票。先验只读清单再跑登录，避免把演练新增行混进恢复对账。仅测试合成身份，不在远端开放真实备份库。
- 云端演练最小写权限是**仅测试账户** D1 Edit、Workers Scripts Edit；如需创建上述隔离 KV/R2，再由测试账户运营身份用 Workers KV Storage Edit、Workers R2 Storage Edit 创建，生产每天任务不持有这些权限。若没有独立测试账户，先只跑本地 Workerd 和 SQLite，不借生产账户演练。记录每步 UTC、源码版本、密文 SHA/字节数、逐表数量是否一致、完整性结果、失败分类、RTO 和清理回执；不放用户数据、令牌、验证码、密码或私钥。
- 合成库可用 `pnpm exec wrangler d1 execute DB --config ./wrangler.drill.jsonc --remote --file /private-drill/snapshot.sql`。命令只允许使用隔离配置与明确 UUID，不能使用仓库默认 `wrangler.jsonc` 或通用的生产发布脚本。首次切换不可把远端导入命令指向源库。先验约束再绑定 Worker；跑完禁入口并移除演练 Worker/D1/KV/R2 与受限明文。若导入部分失败，保留脱敏证据后重建一个新的测试目标，不向故障目标补写。
- [D1 导入](https://developers.cloudflare.com/d1/best-practices/import-export-data/) · [D1 外键](https://developers.cloudflare.com/d1/sql-api/foreign-keys/) · [权限组](https://developers.cloudflare.com/fundamentals/api/reference/permissions/)

## D1 不是完整 IdP 备份

浏览器/管理会话和注册令牌在单独的 KV，签名私钥与 TOTP 解密关键材料在 `KEY_MATERIAL_R2`（D1 有引用与元数据）。Worker 配置与 secret 不在 D1。此次不导出真实会话、Worker secret 或私钥；实际灾备要做独立的密钥托管和所需公私钥映射验收。接受旧会话丢失并要求重新登录；若无法恢复原 TOTP 钥则必须安排重新绑定。真实切换前必须校验所有启用签名 `kid` 的 R2 对象存在且可读，并隔离/撤销被回退的授权码、刷新令牌、旧会话及其他临时凭据，按可证明的现时停用/授权记录复核；不是导入成功就能对生产放流。旧签名轮换与客户端凭据恢复另行授权，禁止在演练用生产私钥发票。

## 手工执行（定时接入之前）

源库 readback（不是恢复）：`cf d1 get "$D1_UUID" --fields version` 应为 `production`。账户 token 的权限组 ID 用 `cf accounts tokens permission-groups list --name "D1"` 查找，明确选择 **D1 Read**；将账户 scope 指定为 `com.cloudflare.api.account.<ACCOUNT_ID>`。不要把 token 创建输出贴进聊天；只在受限本机保存。账户未缩到单库，脚本每次固定读一个明确 UUID。

```bash
umask 077
python3 scripts/deploy/idp-d1-backup/backup.py \
  --account "$CF_ACCOUNT_ID" --database "$D1_UUID" \
  --token-file "$D1_READ_CREDENTIAL_FILE" \
  --age-bin "$ABSOLUTE_AGE_EXECUTABLE" --recipient "$OFFSITE_AGE_RECIPIENT" \
  --output "$PRIVATE_STAGING/idp-d1-$(date -u +%Y%m%dT%H%M%SZ).sql.age"
```

`PRIVATE_STAGING` 是运行用户自有的 0700 目录；目标必须不存在。脚本只向 stdout 回执密文字节数、SHA、查询数/读行数与 UTC/耗时；`stage=encrypted_local_only` 不表示已上传。SQL 与查询响应只在进程内存，不写临时明文，不启用 core dump 或 shell trace。单条快照 SQL 和恢复语句有长度保护，响应/SQL 各最多 32 MiB；不支持的 SQLite 类型或 schema 形态拒绝，不产半份备份。达到上限时先止住上传、保留最近可恢复副本，再评估方案；不要通过分页拼装冒充一致备份。

恢复回执示例（验证既有密文之后、离线受控目录、确认目标不存在；在受限内存盘更好）：

```bash
umask 077
test ! -e "$PRIVATE_RESTORE/snapshot.sql" && test ! -e "$PRIVATE_RESTORE/restored.sqlite" || exit 1
age -d -i "$OFFLINE_AGE_IDENTITY" "$DOWNLOADED_CIPHERTEXT" > "$PRIVATE_RESTORE/snapshot.sql" || exit 1
sqlite3 -batch -bail "$PRIVATE_RESTORE/restored.sqlite" < "$PRIVATE_RESTORE/snapshot.sql" || exit 1
python3 scripts/deploy/idp-d1-backup/verify.py "$PRIVATE_RESTORE/restored.sqlite" < "$PRIVATE_RESTORE/snapshot.sql"
```

`verify.py` 不执行 stdin 的 SQL；它只读首行加密包内的 manifest，比对逐表数量、schema SHA、SQLite 自增序列、integrity_check 和 FK 检查。验收后按受控恢复流程销毁临时明文，保留脱敏回执。

## 同版双件恢复演练（无账号、无生产配置）

使用 Node 24、Python 3、受信任的 `age` CLI，及已按锁文件安装依赖的 ma_hono 检出。记录两个仓库的 SHA；合成私钥、令牌、seed 和临时明文不要输出、上传或归档。下例仅在自己的隔离机使用。

```sh
set -eu
umask 077
export MA_HONO_ROOT="$(cd ../ma_hono && pwd)"
AGE="$(command -v age)"
test -x "$AGE" && test -x "$MA_HONO_ROOT/node_modules/.bin/wrangler"
DRILL="$(mktemp -d)"
trap 'rm -rf -- "$DRILL"' EXIT
export TMPDIR="$DRILL" PYTHONDONTWRITEBYTECODE=1
DIR=scripts/deploy/idp-d1-backup
python3 -m unittest discover -s "$DIR" -p 'test_*.py'
node "$DIR/build-local.mjs" "$DRILL/bundle"
node "$DIR/paired-drill.mjs" "$AGE" "$DRILL/bundle/index.js"
```

`build-local` 使用独立且无生产资源的配置、无 Cloudflare 凭据，唯一构建命令固定 `--dry-run`；**不要执行生产 ma-auth 部署计划来打测试包**。演练生成新密钥/因子，用实际快照代码封装 D1、实际 Worker 导出模块封装 R2、实际离线恢复器核两个归档。第二份单独合法但摘要不同的 D1 密文必须拒绝且不创建输出目录。两套进程独立且无外呼的 Workerd 各从同一真实解密出的合成 SQL、同一批核过的 R2 材料和三份空 KV 启动。前一实例签发的票须通过后一实例 JWKS，后一实例新票须通过备份前钉住的公钥，原 TOTP 完成登录；旧 Cookie 为 401，重新登录的 Cookie 为 200。程序只输出计数和固定类别，不验证真人管理员、远端 D1/R2、主机定时器或 Free CPU 余量。离线 age 私钥不进入正式主机或 CI。

兼容用例（只验证合成 D1 逻辑快照和基础登录，不代替以上配对演练）：在 0700 目录中执行 `fixture.py`，并对同一目录的 `bundle/index.js` 执行 `smoke-local.cjs`。
