# 整机重建操作单（公开版——内部地址与主机细节在内部受控文档）

目标：生产主机整体丢失后，在全新主机上仅用仓库、公开可取的发布包、加密异地备份和维护者提供的密钥，恢复到能登录、能读写、能实时更新。

演练实证（x86 演练机、合成备份、自签证书，2026-12-17）：空 TiKV 数据目录起步到「行数核对+写入+LIVE 实时通知全部通过」共 **172 秒**；origin（Bun 后端）再约 70 秒完成迁移并服务 /health。分段：TiKV store Up 14s、数据库健康 +12s、加密备份解密恢复 +146s、核验即时。生产数据量远大于合成集，恢复段按比例放大——数据库层恢复此前单独演练约 8 分钟（当时数据量）。**最坏数据丢失：每日一次备份，RPO ≤ 24 小时——即最多丢失灾后备份点之后的全部写入。**

## 0. 前置：密钥清单（人工提供，脚本只做格式检查）

| 密钥 | 格式 | 唯一性 |
|---|---|---|
| 备份解密私钥（CMS recipient key） | PEM RSA-3072 | **全产品唯一一份，在维护者机器** |
| 数据库 root 凭证 | JSON {"user","password"} | 可重设 |
| TiKV mTLS CA+证书+私钥 | PEM 三件 | 不可再生（重签即换集群身份） |
| server.env 全部 116 键 | dotenv | 逐项人工 |
| TURN shared-secret | hex 64 | 可重签（须同步 server.env） |
| livekit 密钥 | yaml/env | 人工 |
| edge 共享密钥、各告警 webhook、对象存储凭证 | 各异 | 人工 |
| 维护者 SSH 公钥 | authorized_keys 行 | 人工 |

## 1. 恢复顺序（自动/人工分界）

| # | 阶段 | 自动 | 人工 |
|---|---|---|---|
| 1 | 新机 provisioning、SSH 密钥、hostname/DNS 准备 | 脚本 `base` | 云控制台开机、密钥首登 |
| 2 | 基础包（podman/caddy/coturn/rclone/bun/iptables-persistent） | 脚本 `base` | livekit-server 手动下载（架构对应） |
| 3 | 密钥就位（/etc 各 env、TiKV 证书、备份私钥临时引入） | 格式检查 `check-inputs` | 维护者拷贝，0600 |
| 4 | TiKV+PD（二进制重下或备份介质、units、数据目录注意符号链接解析） | 脚本 `tikv` | — |
| 5 | SurrealDB 单色（镜像 pull/oci-archive，版本门硬校验提交+架构） | 脚本 `db` | — |
| 6 | 数据恢复（解密+逐库导入+验收；目标必须空、实例配置须与来源一致） | 脚本 `restore-data` | 私钥批准取出 |
| 7 | origin（server.env+单元+依赖+首次启动迁移） | 脚本 `origin` | server.env 内容 |
| 8 | Caddy（配置+ACME 自动重签，需 DNS 已切换） | 模板复制 | DNS 切换决策 |
| 9 | coturn/livekit/egress | 模板复制+密钥行 | 密钥提供 |
| 10 | 备份+监控+告警 7 套 env、timers | 单元安装 | 凭证提供 |
| 11 | 核验：行数核对、写、LIVE、登录链路 | 脚本 `verify` | 浏览器登录终验 |
| 12 | 首备验证+回执 | 手动 systemctl start | — |

## 2. 已实证的关键约束

- 恢复目标实例配置必须与备份来源一致（QUERY_TIMEOUT 等 system config 比对不等即拒）
- 恢复目标必须为空实例
- restore 需要归档名+独立 SHA256+私钥三件
- `/var/lib/sck-tikv-*` 是符号链接，脚本须 readlink 解析真实位置
- podman 3.4.4 多架构镜像在 x86 主机的行为见差异节

## 3. 脚本

`scripts/deploy/host-rebuild/sck-host-rebuild.sh <阶段>`，密钥经 `RB_SECRETS_FILE` 引入，脚本内零密钥。阶段：check-inputs / base / tikv / db / restore-data / origin / verify。

## 4. x86 演练 vs arm64 生产——不可直接套用的结论

- **镜像**：生产 arm64 镜像经维护者生产实测可正确解析；x86 演练机的 podman 3.4.4 多架构 tar 行为不能外推——生产必须以「版本门」（运行 version 比对提交+架构）为硬条件
- **TiKV 二进制**：演练用 docker 官方 x86 镜像；生产是 /opt 下手动放置的 arm64 二进制——重建须从 pingcap 发布取 arm64 版或备份介质，x86 二进制不能上 arm64 机
- **bun/livekit**：同理须 arm64 构建
- **性能与耗时**：x86 演练机数字只作流程验证，不代表 arm64 生产耗时
- 可套用：恢复顺序、约束条件（空目标/配置一致/三件齐备）、备份解密恢复机制本身（openssl/rclone 架构无关）

## 5. 演练未覆盖、按文档恢复的层

Caddy ACME 重签（依赖真实 DNS）、coturn/livekit 服务实证、7 套告警/备份 env 生效、对象存储真实回读（演练用 local remote）。这些层为配置文件复制+密钥注入，风险低但未整机实证。
